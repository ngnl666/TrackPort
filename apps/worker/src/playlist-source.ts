import type { VideoDetails } from './adapters/youtube.adapter.js';

/** "Aimer - Topic" is YouTube's auto-generated channel for the artist Aimer */
const channelName = (channel: string | null) => channel?.replace(/\s+-\s+Topic$/, '') ?? '';

/** One line per video for the parser; a track's raw text maps it back to its video */
export const playlistLine = (v: VideoDetails) => `${v.title} [channel: ${channelName(v.channel)}]`;

/**
 * The source video of each parsed track, by position. The parser copies each playlist line
 * into raw verbatim; a track that cannot be traced back to one line gets null and is searched
 * like pasted text.
 */
export function linkToVideos(tracks: { raw: string }[], videos: VideoDetails[]): (string | null)[] {
  const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  const lines = videos.map((v) => norm(playlistLine(v)));
  const used = new Set<number>();
  const take = (test: (line: string) => boolean) => {
    const i = lines.findIndex((line, i) => !used.has(i) && test(line));
    if (i === -1) return null;
    used.add(i);
    return videos[i]!.videoId;
  };
  return tracks.map(({ raw }) => {
    const r = norm(raw);
    if (!r) return null;
    return take((line) => line === r) ?? take((line) => line.includes(r) || r.includes(line));
  });
}
