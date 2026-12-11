import type { PlaylistPrivacy } from '@trackport/contracts';
import { failures, QuotaExhausted } from '../errors.js';
import type { AccessTokenSource } from '../oauth/google-tokens.js';
import { decodeEntities } from './youtube.adapter.js';
import { PlaylistGone, type PlaylistClient, type PlaylistEntry } from './youtube-playlists.js';

const API = 'https://api.spotify.com/v1';
/** Search returns at most 10 per request since February 2026 */
const SEARCH_LIMIT = 5;
/** /me/playlists pages of 50, playlist items pages of 100 */
const MAX_PAGES = 10;
const PAUSE_KEY = 'ratelimit:spotify';

export interface SpotifyTrack {
  /** spotify:track:{id}, what playlists take */
  uri: string;
  id: string;
  name: string;
  artists: string[];
  durationMs: number | null;
  isrc: string | null;
}

/** Track lookups; the export resolver uses these to place each matched song on Spotify */
export interface SpotifyCatalog {
  /** Exact recording lookup by ISRC (from MusicBrainz) */
  byIsrc(isrc: string): Promise<SpotifyTrack[]>;
  /**
   * fields: `track:"…" artist:"…"`, precise but misses a title with an extra subtitle or an
   * artist written in another script; plain: "artist title", broader
   */
  search(artist: string | null, title: string, mode?: 'fields' | 'plain'): Promise<SpotifyTrack[]>;
}

/** Everything an export needs from one user's Spotify account */
export type SpotifyClient = PlaylistClient & SpotifyCatalog;
export type SpotifyClientFactory = (userId: string) => SpotifyClient;
export const SPOTIFY_CLIENTS = Symbol.for('trackport.spotify-clients');

export const spotifyPlaylistUrl = (playlistId: string) =>
  `https://open.spotify.com/playlist/${playlistId}`;

/**
 * Spotify's rate limit, shared by every worker: a 429 parks all Spotify work until its
 * Retry-After instead of each job retrying on its own (spec: ratelimit:spotify).
 */
export class SpotifyPause {
  constructor(
    private readonly redis: {
      get(k: string): Promise<string | null>;
      set(k: string, v: string, mode: 'PX', ms: number): Promise<unknown>;
    },
  ) {}

  async until(): Promise<number | null> {
    const v = Number(await this.redis.get(PAUSE_KEY));
    return v > Date.now() ? v : null;
  }

  async pauseFor(seconds: number): Promise<number> {
    const until = Date.now() + Math.max(1, seconds) * 1000;
    await this.redis.set(PAUSE_KEY, String(until), 'PX', until - Date.now());
    return until;
  }
}

interface ApiTrack {
  id?: string;
  uri?: string;
  name?: string;
  duration_ms?: number;
  artists?: { name?: string }[];
  external_ids?: { isrc?: string };
}

class SpotifyError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`Spotify ${status}: ${body.slice(0, 300)}`);
  }
}

/**
 * Spotify Web API as one user (their OAuth token, Personal tier). February 2026 paths:
 * POST /me/playlists, /playlists/{id}/items. Writes use the plain network fetch, like the
 * YouTube export: replaying a recorded insert would only pretend to export.
 *
 * Adds are not retried here: a 5xx may still have added the song, so the whole export job is
 * retried and lists the playlist again before adding anything.
 */
export class SpotifyApi implements SpotifyClient {
  constructor(
    private readonly userId: string,
    private readonly tokens: AccessTokenSource,
    private readonly pause: SpotifyPause,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async byIsrc(isrc: string): Promise<SpotifyTrack[]> {
    return this.searchTracks(`isrc:${isrc.replace(/[^A-Za-z0-9]/g, '')}`);
  }

  async search(
    artist: string | null,
    title: string,
    mode: 'fields' | 'plain' = 'fields',
  ): Promise<SpotifyTrack[]> {
    const quote = (s: string) => s.replace(/["]/g, ' ').trim();
    const q =
      mode === 'plain'
        ? [artist, title]
            .filter(Boolean)
            .map((s) => quote(s!))
            .join(' ')
        : [`track:"${quote(title)}"`, artist ? `artist:"${quote(artist)}"` : '']
            .filter(Boolean)
            .join(' ');
    return this.searchTracks(q.slice(0, 250));
  }

  async findByMarker(marker: string): Promise<string | null> {
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await this.call<{
        items?: { id?: string; description?: string | null }[];
        next?: string | null;
      }>('GET', `/me/playlists?limit=50&offset=${page * 50}`);
      const hit = body.items?.find((p) => decodeEntities(p.description ?? '').includes(marker));
      if (hit?.id) return hit.id;
      if (!body.next) return null;
    }
    return null;
  }

  async create(title: string, description: string, privacy: PlaylistPrivacy): Promise<string> {
    const body = await this.call<{ id?: string }>('POST', '/me/playlists', {
      name: title,
      description,
      // Spotify has no "unlisted": anything but public stays private
      public: privacy === 'public',
    });
    if (!body.id) throw new Error('Spotify created a playlist without an id');
    return body.id;
  }

  /** The playlist's track URIs in order; throws PlaylistGone when it was deleted */
  async items(playlistId: string): Promise<PlaylistEntry[]> {
    const out: PlaylistEntry[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await this.playlistCall<{
        items?: { item?: { uri?: string } | null }[];
        next?: string | null;
      }>(
        playlistId,
        'GET',
        `/playlists/${playlistId}/items?limit=100&offset=${page * 100}&fields=items(item(uri)),next`,
      );
      for (const entry of body.items ?? []) {
        // A local file or an unavailable item can come back without a URI; it still holds a
        // position, so it is kept (under a name no song has) for the indexes to line up
        const uri = entry.item?.uri ?? `unknown:${out.length}`;
        out.push({ itemId: uri, id: uri });
      }
      if (!body.next) break;
    }
    return out;
  }

  async add(
    playlistId: string,
    uri: string,
    position: number | null,
  ): Promise<'added' | 'unavailable'> {
    try {
      await this.playlistCall(playlistId, 'POST', `/playlists/${playlistId}/items`, {
        uris: [uri],
        ...(position !== null && { position }),
      });
      return 'added';
    } catch (err) {
      // An invalid or removed track id: leave it out, keep exporting the rest
      if (err instanceof SpotifyError && err.status === 400) return 'unavailable';
      throw err;
    }
  }

  /** Spotify removes by URI: every copy of the track goes */
  async remove(playlistId: string, entry: PlaylistEntry): Promise<void> {
    await this.playlistCall(playlistId, 'DELETE', `/playlists/${playlistId}/items`, {
      items: [{ uri: entry.id }],
    });
  }

  async move(playlistId: string, _entry: PlaylistEntry, from: number, to: number): Promise<void> {
    // insert_before counts positions before the move: moving down lands one past the target
    await this.playlistCall(playlistId, 'PUT', `/playlists/${playlistId}/items`, {
      range_start: from,
      insert_before: to > from ? to + 1 : to,
    });
  }

  private async searchTracks(q: string): Promise<SpotifyTrack[]> {
    const body = await this.call<{ tracks?: { items?: ApiTrack[] } }>(
      'GET',
      `/search?type=track&limit=${SEARCH_LIMIT}&q=${encodeURIComponent(q)}`,
    );
    return (body.tracks?.items ?? []).flatMap((t) =>
      t.id && t.uri
        ? [
            {
              id: t.id,
              uri: t.uri,
              name: t.name ?? '',
              artists: (t.artists ?? []).map((a) => a.name ?? '').filter(Boolean),
              durationMs: t.duration_ms ?? null,
              isrc: t.external_ids?.isrc?.toUpperCase() ?? null,
            },
          ]
        : [],
    );
  }

  /** A 404 on a playlist endpoint means the user deleted the playlist */
  private async playlistCall<T>(playlistId: string, method: string, path: string, json?: unknown) {
    try {
      return await this.call<T>(method, path, json);
    } catch (err) {
      if (err instanceof SpotifyError && err.status === 404) throw new PlaylistGone(playlistId);
      throw err;
    }
  }

  private async call<T>(method: string, path: string, json?: unknown, retried = false): Promise<T> {
    const paused = await this.pause.until();
    if (paused) throw new QuotaExhausted('spotify', undefined, paused);

    const token = await this.tokens.accessToken(this.userId, { forceRefresh: retried });
    const res = await this.fetchFn(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(json !== undefined && { 'content-type': 'application/json' }),
      },
      body: json === undefined ? undefined : JSON.stringify(json),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) return (res.status === 204 ? {} : await res.json()) as T;

    const text = await res.text();
    const err = new SpotifyError(res.status, text);
    // An access token revoked or expired early: refresh once, then ask the user to reconnect
    if (res.status === 401) {
      if (!retried) return this.call<T>(method, path, json, true);
      throw failures.spotifyReauthorize(err);
    }
    if (res.status === 429) {
      // QUOTA_EXCEEDED: Spotify asks apps to stop, not retry. Plain 429: wait Retry-After
      if (/QUOTA_EXCEEDED/.test(text)) throw failures.spotifyQuota(err);
      const until = await this.pause.pauseFor(Number(res.headers.get('retry-after')) || 30);
      throw new QuotaExhausted('spotify', err, until);
    }
    // Not on the app's allowlist (User Management), or a scope missing
    if (res.status === 403) throw failures.spotifyForbidden(err);
    throw err; // 404 handled by the caller; 5xx retried by BullMQ
  }
}
