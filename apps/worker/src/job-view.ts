import type { JobTrack } from '@trackport/contracts';
import { asc, eq, jobTracks, trackCandidates, type Database } from '@trackport/db';
import { songlinkUrl, youtubeUrl } from './youtube/video-search.js';

type TrackRow = typeof jobTracks.$inferSelect;
type CandidateRow = typeof trackCandidates.$inferSelect;

/** One shape for GET /jobs/:id, the SSE events and the CSV, built from the same rows */
export function toJobTrack(track: TrackRow, selected: CandidateRow | null): JobTrack {
  const youtube =
    selected?.provider === 'youtube'
      ? {
          videoId: selected.externalId,
          title: selected.title,
          channel: selected.artist,
          url: youtubeUrl(selected.externalId),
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
  };
}

/** All tracks of a job in playlist order, each with its selected candidate */
export async function loadJobTracks(db: Database, jobId: string): Promise<JobTrack[]> {
  const rows = await db
    .select({ track: jobTracks, selected: trackCandidates })
    .from(jobTracks)
    .leftJoin(trackCandidates, eq(trackCandidates.id, jobTracks.selectedCandidateId))
    .where(eq(jobTracks.jobId, jobId))
    .orderBy(asc(jobTracks.position));
  return rows.map((r) => toJobTrack(r.track, r.selected));
}
