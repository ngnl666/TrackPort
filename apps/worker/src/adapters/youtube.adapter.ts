import { failures } from '../errors.js';

export interface VideoHit {
  videoId: string;
  title: string;
  channel: string | null;
}

export interface VideoSearch {
  /** First result for the query, or null when YouTube finds nothing */
  first(query: string): Promise<VideoHit | null>;
}

/** DI token, so tests and local runs can avoid spending YouTube quota */
export const VIDEO_SEARCH = Symbol.for('trackport.video-search');

export const youtubeUrl = (videoId: string) => `https://www.youtube.com/watch?v=${videoId}`;
/** song.link resolves its short form directly; no API call (its public API needs a key now) */
export const songlinkUrl = (videoId: string) => `https://song.link/y/${videoId}`;

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
};

/** The Data API returns snippet titles HTML-escaped ("Don&#39;t Stop") */
export function decodeEntities(s: string): string {
  return s
    .replace(/&(amp|lt|gt|quot|apos|#39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));
}

interface SearchListResponse {
  items?: { id?: { videoId?: string }; snippet?: { title?: string; channelTitle?: string } }[];
}

/**
 * YouTube Data API v3 search.list. Each call costs 100 units of the 10,000-unit daily quota
 * (about 100 searches a day), which is why week 3 adds the mapping table and a quota budgeter.
 * Week 2 deliberately takes the first result with no scoring.
 */
export class YouTubeVideoSearch implements VideoSearch {
  constructor(private readonly apiKey: string) {}

  async first(query: string): Promise<VideoHit | null> {
    const url = new URL('https://www.googleapis.com/youtube/v3/search');
    url.search = new URLSearchParams({
      part: 'snippet',
      type: 'video',
      maxResults: '1',
      q: query,
      key: this.apiKey,
    }).toString();
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      const body = await res.text();
      const err = new Error(`YouTube search failed: ${res.status} ${body}`);
      // Quota resets at midnight Pacific time, so retrying minutes later cannot help.
      // Week 3 turns this into a delayed job that resumes after the reset instead of failing
      if (res.status === 403 && /quotaExceeded|dailyLimitExceeded/.test(body)) {
        throw failures.youtubeQuotaExceeded(err);
      }
      // Bad key, API not enabled for the project, key restrictions: an operator has to fix these
      if (res.status === 400 || res.status === 403) throw failures.youtubeUnavailable(err);
      throw err; // 5xx and the like: let BullMQ retry
    }
    const body = (await res.json()) as SearchListResponse;
    const item = body.items?.[0];
    const videoId = item?.id?.videoId;
    if (!videoId) return null;
    return {
      videoId,
      title: decodeEntities(item.snippet?.title ?? ''),
      channel: item.snippet?.channelTitle ? decodeEntities(item.snippet.channelTitle) : null,
    };
  }
}
