import { failures, QuotaExhausted } from '../errors.js';

export interface VideoResult {
  videoId: string;
  title: string;
  channel: string | null;
}

export interface VideoDetails extends VideoResult {
  durationMs: number | null;
}

export interface PlaylistPage {
  /** Playable videos only: deleted and private entries are left out */
  items: VideoResult[];
  nextPageToken: string | null;
}

export interface YouTubeClient {
  /** search.list: up to `max` videos. Costs 100 units and one of the ~100 daily searches */
  search(query: string, max: number): Promise<VideoResult[]>;
  /** videos.list: durations in ms for up to 50 ids. Costs 1 unit */
  durations(videoIds: string[]): Promise<Map<string, number>>;
  /** videos.list with title and channel, for a video the user pasted. Null if it does not exist. 1 unit */
  video(videoId: string): Promise<VideoDetails | null>;
  /**
   * playlistItems.list: one page (up to 50 entries) of a playlist. 1 unit. Throws
   * failures.playlistNotFound for a missing or private playlist
   */
  playlistPage(playlistId: string, pageToken: string | null): Promise<PlaylistPage>;
}

/** Shared with the web app, which checks a pasted link before sending it */
export { parsePlaylistLink, parseVideoId } from '@trackport/contracts';

/** DI token, so tests swap in a fake and local runs can replay recorded responses */
export const YOUTUBE_CLIENT = Symbol.for('trackport.youtube-client');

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

/** ISO 8601 durations as YouTube returns them: PT4M29S, PT1H2M, P0D (live streams) */
export function parseIsoDuration(iso: string): number | null {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso);
  if (!m) return null;
  const [d, h, min, s] = m.slice(1).map((v) => Number(v ?? 0));
  const ms = (((d! * 24 + h!) * 60 + min!) * 60 + s!) * 1000;
  return ms > 0 ? ms : null;
}

interface SearchListResponse {
  items?: { id?: { videoId?: string }; snippet?: { title?: string; channelTitle?: string } }[];
}
interface PlaylistItemsResponse {
  nextPageToken?: string;
  items?: {
    snippet?: {
      title?: string;
      /** Missing for deleted and private videos */
      videoOwnerChannelTitle?: string;
      resourceId?: { videoId?: string };
    };
  }[];
}
interface VideosListResponse {
  items?: {
    id?: string;
    snippet?: { title?: string; channelTitle?: string };
    contentDetails?: { duration?: string };
  }[];
}

/** YouTube Data API v3 over an injectable fetch (live, record or replay) */
export class YouTubeApi implements YouTubeClient {
  constructor(
    private readonly apiKey: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async search(query: string, max: number): Promise<VideoResult[]> {
    const body = await this.get<SearchListResponse>('search', {
      part: 'snippet',
      type: 'video',
      maxResults: String(max),
      q: query,
    });
    return (body.items ?? []).flatMap((item) => {
      const videoId = item.id?.videoId;
      if (!videoId) return [];
      return [
        {
          videoId,
          title: decodeEntities(item.snippet?.title ?? ''),
          channel: item.snippet?.channelTitle ? decodeEntities(item.snippet.channelTitle) : null,
        },
      ];
    });
  }

  async durations(videoIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (videoIds.length === 0) return out;
    const body = await this.get<VideosListResponse>('videos', {
      part: 'contentDetails',
      id: videoIds.slice(0, 50).join(','),
    });
    for (const item of body.items ?? []) {
      const ms = parseIsoDuration(item.contentDetails?.duration ?? '');
      if (item.id && ms !== null) out.set(item.id, ms);
    }
    return out;
  }

  async video(videoId: string): Promise<VideoDetails | null> {
    const body = await this.get<VideosListResponse>('videos', {
      part: 'snippet,contentDetails',
      id: videoId,
    });
    const item = body.items?.[0];
    if (!item?.id) return null;
    return {
      videoId: item.id,
      title: decodeEntities(item.snippet?.title ?? ''),
      channel: item.snippet?.channelTitle ? decodeEntities(item.snippet.channelTitle) : null,
      durationMs: parseIsoDuration(item.contentDetails?.duration ?? ''),
    };
  }

  async playlistPage(playlistId: string, pageToken: string | null): Promise<PlaylistPage> {
    const body = await this.get<PlaylistItemsResponse>('playlistItems', {
      part: 'snippet',
      playlistId,
      maxResults: '50',
      ...(pageToken && { pageToken }),
    });
    return {
      items: (body.items ?? []).flatMap(({ snippet }) => {
        const videoId = snippet?.resourceId?.videoId;
        // "Deleted video" / "Private video" entries have no owner channel and cannot be played
        if (!videoId || !snippet?.videoOwnerChannelTitle) return [];
        return [
          {
            videoId,
            title: decodeEntities(snippet.title ?? ''),
            channel: decodeEntities(snippet.videoOwnerChannelTitle),
          },
        ];
      }),
      nextPageToken: body.nextPageToken ?? null,
    };
  }

  private async get<T>(endpoint: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`https://www.googleapis.com/youtube/v3/${endpoint}`);
    url.search = new URLSearchParams({ ...params, key: this.apiKey }).toString();
    const res = await this.fetchFn(url, { signal: AbortSignal.timeout(10_000) });
    if (res.ok) return (await res.json()) as T;

    const body = await res.text();
    const err = new Error(`YouTube ${endpoint} failed: ${res.status} ${body}`);
    // The daily quota resets at midnight Pacific time; the job waits for it instead of failing
    if (res.status === 403 && /quotaExceeded|dailyLimitExceeded/.test(body)) {
      throw new QuotaExhausted('youtube', err);
    }
    // A wrong link or a private playlist: the user has to fix the input
    if (
      endpoint === 'playlistItems' &&
      (res.status === 404 || /playlistNotFound|playlistItemsNotAccessible/.test(body))
    ) {
      throw failures.playlistNotFound(err);
    }
    // Bad key, API not enabled, key restrictions: an operator has to fix these
    if (res.status === 400 || res.status === 403) throw failures.youtubeUnavailable(err);
    throw err; // 5xx and the like: let BullMQ retry
  }
}
