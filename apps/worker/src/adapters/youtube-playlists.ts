import type { PlaylistPrivacy } from '@trackport/contracts';
import { failures, QuotaExhausted } from '../errors.js';
import type { AccessTokenSource } from '../oauth/google-tokens.js';

/** Quota units per call (YouTube Data API v3 cost table); charged to the budget before each call */
export const PLAYLIST_COSTS = { list: 1, create: 50, add: 50 } as const;

/** The playlist was deleted on YouTube after an earlier export */
export class PlaylistGone extends Error {
  constructor(readonly playlistId: string) {
    super(`playlist ${playlistId} no longer exists`);
    this.name = 'PlaylistGone';
  }
}

/** Writes to one user's YouTube account */
export interface PlaylistClient {
  /**
   * A playlist of this user whose description contains `marker`. Finds the playlist an earlier
   * attempt created when the response was lost before its id could be saved
   */
  findByMarker(marker: string): Promise<string | null>;
  create(title: string, description: string, privacy: PlaylistPrivacy): Promise<string>;
  /** Video ids already in the playlist; throws PlaylistGone when it was deleted */
  videoIds(playlistId: string): Promise<Set<string>>;
  /** 'unavailable' when the video no longer exists; it is skipped */
  add(playlistId: string, videoId: string): Promise<'added' | 'unavailable'>;
}

/** Builds a client acting as `userId`; tests swap in an in-memory playlist */
export type PlaylistClientFactory = (userId: string) => PlaylistClient;
export const YOUTUBE_PLAYLISTS = Symbol.for('trackport.youtube-playlists');

export const playlistUrl = (playlistId: string) =>
  `https://www.youtube.com/playlist?list=${playlistId}`;

const API = 'https://www.googleapis.com/youtube/v3';
/** Pages of playlists.list / playlistItems.list read at most; 50 items per page */
const MAX_PAGES = 10;

interface Page<T> {
  items?: T[];
  nextPageToken?: string;
}
interface ErrorBody {
  error?: { errors?: { reason?: string }[] };
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string | undefined,
    body: string,
  ) {
    super(`YouTube ${status} ${reason ?? ''}: ${body.slice(0, 300)}`);
  }
}

/**
 * YouTube Data API writes with the user's OAuth token. Uses the plain network fetch, never the
 * recording fetch: replaying a playlist insert would only pretend to export.
 *
 * Inserts are not retried here. A 5xx may still have added the video, so the whole export job
 * is retried instead, and it lists the playlist again before adding anything (dedupe).
 */
export class YouTubePlaylistApi implements PlaylistClient {
  constructor(
    private readonly userId: string,
    private readonly tokens: AccessTokenSource,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async findByMarker(marker: string): Promise<string | null> {
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await this.call<Page<{ id?: string; snippet?: { description?: string } }>>(
        'GET',
        'playlists',
        { part: 'snippet', mine: 'true', maxResults: '50', ...(pageToken && { pageToken }) },
      );
      const hit = body.items?.find((p) => p.snippet?.description?.includes(marker));
      if (hit?.id) return hit.id;
      pageToken = body.nextPageToken;
      if (!pageToken) break;
    }
    return null;
  }

  async create(title: string, description: string, privacy: PlaylistPrivacy): Promise<string> {
    const body = await this.call<{ id?: string }>(
      'POST',
      'playlists',
      { part: 'snippet,status' },
      { snippet: { title, description }, status: { privacyStatus: privacy } },
    );
    if (!body.id) throw new Error('YouTube created a playlist without an id');
    return body.id;
  }

  async videoIds(playlistId: string): Promise<Set<string>> {
    const ids = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      let body: Page<{ contentDetails?: { videoId?: string } }>;
      try {
        body = await this.call('GET', 'playlistItems', {
          part: 'contentDetails',
          playlistId,
          maxResults: '50',
          ...(pageToken && { pageToken }),
        });
      } catch (err) {
        if (err instanceof ApiError && err.reason === 'playlistNotFound') {
          throw new PlaylistGone(playlistId);
        }
        throw err;
      }
      for (const item of body.items ?? []) {
        if (item.contentDetails?.videoId) ids.add(item.contentDetails.videoId);
      }
      pageToken = body.nextPageToken;
      if (!pageToken) break;
    }
    return ids;
  }

  async add(playlistId: string, videoId: string): Promise<'added' | 'unavailable'> {
    try {
      await this.call(
        'POST',
        'playlistItems',
        { part: 'snippet' },
        { snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId } } },
      );
      return 'added';
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.reason === 'videoNotFound') return 'unavailable';
        if (err.reason === 'playlistNotFound') throw new PlaylistGone(playlistId);
      }
      throw err;
    }
  }

  private async call<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    params: Record<string, string>,
    json?: unknown,
  ): Promise<T> {
    const url = new URL(`${API}/${endpoint}`);
    url.search = new URLSearchParams(params).toString();
    const send = async (forceRefresh: boolean) =>
      this.fetchFn(url, {
        method,
        headers: {
          authorization: `Bearer ${await this.tokens.accessToken(this.userId, { forceRefresh })}`,
          ...(json !== undefined && { 'content-type': 'application/json' }),
        },
        body: json === undefined ? undefined : JSON.stringify(json),
        signal: AbortSignal.timeout(15_000),
      });

    let res = await send(false);
    // An access token can die early (revoked session, clock skew): refresh once and retry
    if (res.status === 401) res = await send(true);
    if (res.ok) return (await res.json()) as T;

    const text = await res.text();
    let reason: string | undefined;
    try {
      reason = (JSON.parse(text) as ErrorBody).error?.errors?.[0]?.reason;
    } catch {
      // not JSON: keep reason undefined
    }
    const err = new ApiError(res.status, reason, text);
    if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
      throw new QuotaExhausted('youtube', err);
    }
    if (reason === 'youtubeSignupRequired') throw failures.youtubeNoChannel(err);
    if (res.status === 401 || reason === 'insufficientPermissions') {
      throw failures.youtubeReauthorize(err);
    }
    // Handled by the caller (playlist or video gone)
    if (res.status === 404 || reason === 'videoNotFound') throw err;
    // Anything else 4xx is a request YouTube will keep refusing
    if (res.status >= 400 && res.status < 500 && res.status !== 409 && res.status !== 429) {
      throw failures.exportUnavailable(err);
    }
    throw err; // 409, 429, 5xx: retried by BullMQ
  }
}
