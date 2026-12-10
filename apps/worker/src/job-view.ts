import { coverArtUrl, type JobTrack, type MatchSource } from '@trackport/contracts';
import {
  asc,
  canonicalTracks,
  eq,
  jobTracks,
  sql,
  trackCandidates,
  type Database,
} from '@trackport/db';
import { songlinkUrl, youtubeUrl } from './adapters/youtube.adapter.js';

type TrackRow = typeof jobTracks.$inferSelect;
type CandidateRow = typeof trackCandidates.$inferSelect;

/** Playlist order: where the user dragged it, else the order pasted */
export const playlistOrder = sql<number>`coalesce(${jobTracks.playlistOrder}, ${jobTracks.position})`;

/** One shape for GET /jobs/:id, the SSE events and the CSV, built from the same rows */
export function toJobTrack(
  track: TrackRow,
  selected: CandidateRow | null,
  { releaseGroupMbid = null }: { releaseGroupMbid?: string | null } = {},
): JobTrack {
  const source: MatchSource = track.matchSource ?? 'search';
  const youtube =
    selected?.provider === 'youtube'
      ? {
          videoId: selected.externalId,
          title: selected.title,
          channel: selected.artist,
          url: youtubeUrl(selected.externalId),
          score: selected.score,
          decidedBy: selected.decidedBy,
          source,
        }
      : null;
  return {
    id: track.id,
    position: track.position,
    rawText: track.rawText,
    artist: track.artist,
    title: track.title,
    version: track.version,
    status: track.status,
    youtube,
    songlinkUrl: youtube ? songlinkUrl(youtube.videoId) : null,
    coverUrl: releaseGroupMbid ? coverArtUrl(releaseGroupMbid) : null,
    included: track.included,
    order: track.playlistOrder ?? track.position,
  };
}

/** The release group of a track's canonical song, for its cover; null when unknown */
export async function releaseGroupOf(
  db: Database,
  canonicalTrackId: string | null,
): Promise<string | null> {
  if (!canonicalTrackId) return null;
  const [row] = await db
    .select({ id: canonicalTracks.releaseGroupMbid })
    .from(canonicalTracks)
    .where(eq(canonicalTracks.id, canonicalTrackId));
  return row?.id ?? null;
}

/** All tracks of a job in playlist order, each with its selected candidate and cover */
export async function loadJobTracks(db: Database, jobId: string): Promise<JobTrack[]> {
  const rows = await db
    .select({
      track: jobTracks,
      selected: trackCandidates,
      releaseGroupMbid: canonicalTracks.releaseGroupMbid,
    })
    .from(jobTracks)
    .leftJoin(trackCandidates, eq(trackCandidates.id, jobTracks.selectedCandidateId))
    .leftJoin(canonicalTracks, eq(canonicalTracks.id, jobTracks.canonicalTrackId))
    .where(eq(jobTracks.jobId, jobId))
    .orderBy(asc(playlistOrder), asc(jobTracks.position));
  return rows.map((r) => toJobTrack(r.track, r.selected, { releaseGroupMbid: r.releaseGroupMbid }));
}
