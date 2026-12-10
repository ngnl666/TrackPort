import {
  and,
  asc,
  canonicalTracks,
  eq,
  jobTracks,
  platformMappings,
  sql,
  type Database,
} from '@trackport/db';
import type { SpotifyCatalog, SpotifyTrack } from '../adapters/spotify.adapter.js';
import { scoreCandidate, THRESHOLDS } from '../matching/score.js';

export interface ResolvedItems {
  /** Track URIs in playlist order, each once */
  ids: string[];
  /** Matched songs with no confident Spotify track; left out of the playlist */
  missing: number;
}

/**
 * Places a job's matched songs on Spotify, cheapest first:
 *   1. the shared mapping table (platform spotify), filled by earlier exports
 *   2. the ISRC MusicBrainz gave the canonical track: an exact recording lookup
 *   3. a title + artist search, scored by the same rule as YouTube candidates
 * Matching happens at export time, not during conversion: YouTube stays the core match, and a
 * job that is never exported to Spotify costs no Spotify calls. Every answer found is written
 * to platform_mappings, so the next export of the song stops at step 1.
 */
export class SpotifyResolver {
  constructor(private readonly db: Database) {}

  async resolve(jobId: string, catalog: SpotifyCatalog): Promise<ResolvedItems> {
    const rows = await this.db
      .select({
        artist: jobTracks.artist,
        artistAliases: jobTracks.artistAliases,
        title: jobTracks.title,
        titleAliases: jobTracks.titleAliases,
        version: jobTracks.version,
        rawText: jobTracks.rawText,
        canonicalTrackId: jobTracks.canonicalTrackId,
        isrc: canonicalTracks.isrc,
        canonicalArtist: canonicalTracks.artist,
        durationMs: canonicalTracks.durationMs,
        mapped: platformMappings.externalId,
      })
      .from(jobTracks)
      .leftJoin(canonicalTracks, eq(canonicalTracks.id, jobTracks.canonicalTrackId))
      .leftJoin(
        platformMappings,
        and(
          eq(platformMappings.canonicalTrackId, jobTracks.canonicalTrackId),
          eq(platformMappings.platform, 'spotify'),
        ),
      )
      .where(and(eq(jobTracks.jobId, jobId), eq(jobTracks.status, 'matched')))
      .orderBy(asc(jobTracks.position));

    const ids: string[] = [];
    let missing = 0;
    for (const row of rows) {
      let found: { track: Pick<SpotifyTrack, 'id' | 'uri'>; confidence: number } | null = row.mapped
        ? { track: { id: row.mapped, uri: `spotify:track:${row.mapped}` }, confidence: 1 }
        : null;

      if (!found && row.isrc) {
        const [exact] = await catalog.byIsrc(row.isrc);
        if (exact) found = { track: exact, confidence: 1 };
      }
      if (!found) {
        const query = {
          artist: row.artist ?? row.canonicalArtist,
          artistAliases: row.artistAliases,
          title: row.title ?? row.rawText,
          titleAliases: row.titleAliases,
          version: row.version,
          durationMs: row.durationMs,
        };
        const scored = (await catalog.search(query.artist, query.title))
          .map((t, rank) => ({
            track: t,
            score: scoreCandidate(query, {
              videoId: t.id,
              // Spotify gives clean fields; shaped like a video title the rule already reads
              title: `${t.artists.join(', ')} - ${t.name}`,
              channel: t.artists[0] ?? null,
              durationMs: t.durationMs,
              rank,
            }).score,
          }))
          .sort((a, b) => b.score - a.score);
        // The same recording often appears on an album and a single: no margin rule here,
        // either copy is right, so the top one only has to clear the accept threshold
        const top = scored[0];
        if (top && top.score >= THRESHOLDS.autoAccept) {
          found = { track: top.track, confidence: top.score };
        }
      }

      if (!found) {
        missing++;
        continue;
      }
      if (!row.mapped && row.canonicalTrackId) await this.remember(row.canonicalTrackId, found);
      if (!ids.includes(found.track.uri)) ids.push(found.track.uri);
    }
    return { ids, missing };
  }

  /** Writes the answer to the shared mapping; a user's or admin's choice is never replaced */
  private async remember(
    canonicalTrackId: string,
    found: { track: Pick<SpotifyTrack, 'id'>; confidence: number },
  ) {
    await this.db
      .insert(platformMappings)
      .values({
        canonicalTrackId,
        platform: 'spotify',
        externalId: found.track.id,
        confidence: found.confidence,
        source: 'rule',
      })
      .onConflictDoUpdate({
        target: [platformMappings.platform, platformMappings.canonicalTrackId],
        set: { externalId: found.track.id, confidence: found.confidence },
        setWhere: sql`${platformMappings.source} <> 'user'`,
      });
  }
}
