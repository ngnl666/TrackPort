import type { PlaylistPrivacy } from '@trackport/contracts';
import { failures, JobFailure, QuotaExhausted } from '../errors.js';
import type { AccessTokenSource } from '../oauth/google-tokens.js';

/** Quota units per call (YouTube Data API v3 cost table); charged to the budget before each call */
export const PLAYLIST_COSTS = { list: 1, create: 50, add: 50, remove: 50, move: 50 } as const;

/** One song in a playlist, in order */
export interface PlaylistEntry {
  /** The platform's handle on this copy: YouTube's playlist item id, Spotify's track URI */
  itemId: string;
  /** Video id (YouTube) or track URI (Spotify) */
  id: string;
}

/** The playlist was deleted on YouTube after an earlier export */
export class PlaylistGone extends Error {
  constructor(readonly playlistId: string) {
    super(`playlist ${playlistId} no longer exists`);
    this.name = 'PlaylistGone';
  }
}

/** Writes to one user's playlists (YouTube, and Spotify through the same interface) */
export interface PlaylistClient {
  /**
   * A playlist of this user whose description contains `marker`. Finds the playlist an earlier
   * attempt created when the response was lost before its id could be saved
   */
  findByMarker(marker: string): Promise<string | null>;
  create(title: string, description: string, privacy: PlaylistPrivacy): Promise<string>;
  /** What the playlist holds, in order; throws PlaylistGone when it was deleted */
  items(playlistId: string): Promise<PlaylistEntry[]>;
  /**
   * Inserts at `position` (0-based), or at the end when null. 'unavailable' when the video or
   * track no longer exists; it is skipped
   */
  add(playlistId: string, id: string, position: number | null): Promise<'added' | 'unavailable'>;
  /** Removes the entry at index `at` (Spotify removes every copy of that track) */
  remove(playlistId: string, entry: PlaylistEntry, at: number): Promise<void>;
  /** Moves the entry at index `from` so that it ends up at index `to` */
  move(playlistId: string, entry: PlaylistEntry, from: number, to: number): Promise<void>;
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
    let body: { id?: string };
    try {
      body = await this.call<{ id?: string }>(
        'POST',
        'playlists',
        { part: 'snippet,status' },
        { snippet: { title, description }, status: { privacyStatus: privacy } },
      );
    } catch (err) {
      // playlists.insert names no playlist, so "playlistForbidden" here means the account has no
      // channel to own one (seen on a Google account that never created a YouTube channel)
      if (
        err instanceof JobFailure &&
        err.code === 'export_unavailable' &&
        err.cause instanceof ApiError &&
        err.cause.reason === 'playlistForbidden'
      ) {
        throw failures.youtubeNoChannel(err.cause);
      }
      throw err;
    }
    if (!body.id) throw new Error('YouTube created a playlist without an id');
    return body.id;
  }

  async items(playlistId: string): Promise<PlaylistEntry[]> {
    const entries: (PlaylistEntry & { position: number })[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      let body: Page<{
        id?: string;
        snippet?: { position?: number; resourceId?: { videoId?: string } };
      }>;
      try {
        body = await this.call('GET', 'playlistItems', {
          part: 'snippet',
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
        const videoId = item.snippet?.resourceId?.videoId;
        if (item.id && videoId) {
          entries.push({
            itemId: item.id,
            id: videoId,
            position: item.snippet?.position ?? entries.length,
          });
        }
      }
      pageToken = body.nextPageToken;
      if (!pageToken) break;
    }
    return entries
      .sort((a, b) => a.position - b.position)
      .map(({ itemId, id }) => ({ itemId, id }));
  }

  async add(
    playlistId: string,
    videoId: string,
    position: number | null,
  ): Promise<'added' | 'unavailable'> {
    try {
      await this.call(
        'POST',
        'playlistItems',
        { part: 'snippet' },
        {
          snippet: {
            playlistId,
            resourceId: { kind: 'youtube#video', videoId },
            // Only when inserting mid-list: a position needs the playlist sorted by hand
            ...(position !== null && { position }),
          },
        },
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

  async remove(playlistId: string, entry: PlaylistEntry): Promise<void> {
    try {
      await this.call('DELETE', 'playlistItems', { id: entry.itemId });
    } catch (err) {
      // Already gone (removed by hand, or by an earlier attempt whose response was lost)
      if (err instanceof ApiError && err.reason === 'playlistItemNotFound') return;
      if (err instanceof ApiError && err.reason === 'playlistNotFound') {
        throw new PlaylistGone(playlistId);
      }
      throw err;
    }
  }

  async move(playlistId: string, entry: PlaylistEntry, _from: number, to: number): Promise<void> {
    try {
      await this.call(
        'PUT',
        'playlistItems',
        { part: 'snippet' },
        {
          id: entry.itemId,
          snippet: {
            playlistId,
            resourceId: { kind: 'youtube#video', videoId: entry.id },
            position: to,
          },
        },
      );
    } catch (err) {
      if (err instanceof ApiError && err.reason === 'playlistNotFound') {
        throw new PlaylistGone(playlistId);
      }
      throw err;
    }
  }

  private async call<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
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
    // playlistItems.delete answers 204 with no body
    if (res.ok) return (res.status === 204 ? {} : await res.json()) as T;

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
    // No YouTube channel on this Google account: youtubeSignupRequired on some calls,
    // channelNotFound on playlists.list?mine=true (seen in production)
    if (reason === 'youtubeSignupRequired' || reason === 'channelNotFound') {
      throw failures.youtubeNoChannel(err);
    }
    if (reason === 'manualSortRequired') throw failures.youtubeManualSort(err);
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
