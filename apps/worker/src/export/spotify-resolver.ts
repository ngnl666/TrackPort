import {
  alias,
  and,
  asc,
  canonicalTracks,
  eq,
  jobTracks,
  platformMappings,
  sql,
  trackCandidates,
  type Database,
} from '@trackport/db';
import { playlistOrder } from '../job-view.js';
import type { SpotifyCatalog, SpotifyTrack } from '../adapters/spotify.adapter.js';
import type { ArbiterCandidate, ArbiterTrack } from '../llm/arbiter.js';
import { scoreCandidate, THRESHOLDS, type TrackQuery } from '../matching/score.js';

export interface ResolvedItems {
  /** Track URIs in playlist order, each once */
  ids: string[];
  /** Which job tracks (0-based positions) each URI stands for */
  positionsOf: Map<string, number[]>;
  /** Positions of matched songs with no confident Spotify track; left out of the playlist */
  missing: number[];
}

/**
 * Asks Claude which candidate is the song when the rule is unsure; null when Claude may not
 * run (no key, budget spent) or has no confident answer
 */
export type SpotifyJudge = (
  track: ArbiterTrack,
  candidates: ArbiterCandidate[],
) => Promise<number | null>;

const MIN_JUDGE_SCORE = THRESHOLDS.judge;

interface Found {
  track: Pick<SpotifyTrack, 'id' | 'uri'>;
  confidence: number;
  /** rule: mapping, ISRC or an accepted score; llm: Claude picked among unsure candidates */
  decidedBy: 'rule' | 'llm';
}

/** "Aimer - Topic" is YouTube's auto-generated channel for the artist Aimer */
const channelArtist = (channel: string | null) =>
  channel?.replace(/\s+-\s+Topic$/i, '').trim() || null;

/**
 * Places a job's matched songs on Spotify, cheapest first:
 *   1. the shared mapping table (platform spotify), filled by earlier exports
 *   2. the ISRC MusicBrainz gave the canonical track: an exact recording lookup
 *   3. searches: field filters first (track:"…" artist:"…"), then a plain "artist title"
 *      query, then the aliases; candidates are scored by the same rule as YouTube's
 *   4. Claude, only when the rule found candidates but is not sure (cross-script names:
 *      "bungeitengoku" is 文藝天国 on Spotify; a title with an English subtitle)
 * Matching happens at export time, not during conversion: YouTube stays the core match, and a
 * job that is never exported to Spotify costs no Spotify calls. Every answer found is written
 * to platform_mappings, so the next export of the song stops at step 1.
 */
export class SpotifyResolver {
  constructor(private readonly db: Database) {}

  async resolve(
    jobId: string,
    catalog: SpotifyCatalog,
    judge: SpotifyJudge | null = null,
  ): Promise<ResolvedItems> {
    // The YouTube video picked for the song: its channel is often the artist's native name
    const picked = alias(trackCandidates, 'picked');
    const rows = await this.db
      .select({
        position: jobTracks.position,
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
        youtubeChannel: picked.artist,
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
      .leftJoin(picked, eq(picked.id, jobTracks.selectedCandidateId))
      .where(
        and(
          eq(jobTracks.jobId, jobId),
          eq(jobTracks.status, 'matched'),
          eq(jobTracks.included, true),
        ),
      )
      .orderBy(asc(playlistOrder), asc(jobTracks.position));

    const ids: string[] = [];
    const positionsOf = new Map<string, number[]>();
    const missing: number[] = [];
    for (const row of rows) {
      let found: Found | null = row.mapped
        ? {
            track: { id: row.mapped, uri: `spotify:track:${row.mapped}` },
            confidence: 1,
            decidedBy: 'rule',
          }
        : null;

      if (!found && row.isrc) {
        const [exact] = await catalog.byIsrc(row.isrc);
        if (exact) found = { track: exact, confidence: 1, decidedBy: 'rule' };
      }
      if (!found) {
        const artist = row.artist ?? row.canonicalArtist;
        const channel = channelArtist(row.youtubeChannel);
        const query: TrackQuery = {
          artist,
          artistAliases: [
            ...new Set([...row.artistAliases, ...(channel && channel !== artist ? [channel] : [])]),
          ],
          title: row.title ?? row.rawText,
          titleAliases: row.titleAliases,
          version: row.version,
          durationMs: row.durationMs,
        };
        found = await this.search(query, catalog, judge);
      }

      if (!found) {
        missing.push(row.position);
        continue;
      }
      if (!row.mapped && row.canonicalTrackId) await this.remember(row.canonicalTrackId, found);
      const uri = found.track.uri;
      if (!positionsOf.has(uri)) {
        ids.push(uri);
        positionsOf.set(uri, []);
      }
      positionsOf.get(uri)!.push(row.position);
    }
    return { ids, positionsOf, missing };
  }

  /**
   * Field-filtered search first; when it finds nothing the rule accepts, a plain query and the
   * aliases widen the net. Claude decides only when there are candidates but the rule is unsure
   */
  private async search(
    query: TrackQuery,
    catalog: SpotifyCatalog,
    judge: SpotifyJudge | null,
  ): Promise<Found | null> {
    const candidates = new Map<string, { track: SpotifyTrack; score: number }>();
    const best = () => [...candidates.values()].sort((a, b) => b.score - a.score)[0];
    const accepted = () => {
      const top = best();
      // The same recording often appears on an album and a single: no margin rule here,
      // either copy is right, so the top one only has to clear the accept threshold
      return top && top.score >= THRESHOLDS.autoAccept ? top : null;
    };

    type Attempt = [artist: string | null, title: string, mode: 'fields' | 'plain'];
    const attempts: Attempt[] = [
      [query.artist, query.title, 'fields'],
      [query.artist, query.title, 'plain'],
      ...query.artistAliases.slice(0, 2).map((a): Attempt => [a, query.title, 'plain']),
      ...query.titleAliases.slice(0, 2).map((t): Attempt => [query.artist, t, 'plain']),
    ];
    const tried = new Set<string>();
    for (const [artist, title, mode] of attempts) {
      const key = `${mode}|${artist}|${title}`;
      if (tried.has(key)) continue;
      tried.add(key);
      const results = await catalog.search(artist, title, mode);
      results.forEach((t, rank) => {
        if (candidates.has(t.id)) return;
        const score = scoreCandidate(query, {
          videoId: t.id,
          // Spotify gives clean fields; shaped like a video title the rule already reads
          title: `${t.artists.join(', ')} - ${t.name}`,
          channel: t.artists[0] ?? null,
          durationMs: t.durationMs,
          rank,
        }).score;
        candidates.set(t.id, { track: t, score });
      });
      const hit = accepted();
      if (hit) return { track: hit.track, confidence: hit.score, decidedBy: 'rule' };
    }

    // Unsure: Claude picks among the most plausible few, as it does for YouTube
    const plausible = [...candidates.values()]
      .filter((c) => c.score >= MIN_JUDGE_SCORE / 2)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
    if (!judge || plausible.length === 0) return null;
    const index = await judge(
      { ...query, artist: query.artist },
      plausible.map((c) => ({
        title: `${c.track.artists.join(', ')} - ${c.track.name}`,
        channel: c.track.artists.join(', '),
        durationMs: c.track.durationMs,
      })),
    );
    if (index === null) return null;
    const chosen = plausible[index]!;
    return { track: chosen.track, confidence: chosen.score, decidedBy: 'llm' };
  }

  /** Writes the answer to the shared mapping; a user's or admin's choice is never replaced */
  private async remember(canonicalTrackId: string, found: Found) {
    await this.db
      .insert(platformMappings)
      .values({
        canonicalTrackId,
        platform: 'spotify',
        externalId: found.track.id,
        confidence: found.confidence,
        source: found.decidedBy,
      })
      .onConflictDoUpdate({
        target: [platformMappings.platform, platformMappings.canonicalTrackId],
        set: {
          externalId: found.track.id,
          confidence: found.confidence,
          source: found.decidedBy,
        },
        setWhere: sql`${platformMappings.source} <> 'user'`,
      });
  }
}
