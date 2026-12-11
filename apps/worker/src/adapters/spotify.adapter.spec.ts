import { describe, expect, it, vi } from 'vitest';
import { JobFailure, QuotaExhausted } from '../errors.js';
import { SpotifyApi, SpotifyPause } from './spotify.adapter.js';
import { PlaylistGone } from './youtube-playlists.js';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

/** An in-memory Redis for the shared pause key */
function memoryRedis() {
  const store = new Map<string, string>();
  return {
    store,
    async get(k: string) {
      return store.get(k) ?? null;
    },
    async set(k: string, v: string) {
      store.set(k, v);
      return 'OK';
    },
  };
}

function setup(...responses: Response[]) {
  const fetchFn = vi.fn();
  for (const r of responses) fetchFn.mockResolvedValueOnce(r);
  const tokens = { accessToken: vi.fn().mockResolvedValue('tok') };
  const redis = memoryRedis();
  const api = new SpotifyApi('u1', tokens, new SpotifyPause(redis), fetchFn);
  const url = (i: number) => new URL(fetchFn.mock.calls[i]![0] as string);
  const init = (i: number) => fetchFn.mock.calls[i]![1] as RequestInit;
  return { api, fetchFn, tokens, redis, url, init };
}

const track = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  uri: `spotify:track:${id}`,
  name: 'Sunny Day',
  duration_ms: 269_000,
  artists: [{ name: 'Jay Chou' }],
  external_ids: { isrc: 'twa530211003' },
  ...extra,
});

describe('SpotifyApi', () => {
  it('looks a recording up by ISRC and reads the fields the resolver needs', async () => {
    const { api, url, init } = setup(json({ tracks: { items: [track('t1'), { name: 'no id' }] } }));
    const found = await api.byIsrc('TW-A53-02-11003');

    expect(url(0).pathname).toBe('/v1/search');
    expect(url(0).searchParams.get('q')).toBe('isrc:TWA530211003');
    expect(url(0).searchParams.get('type')).toBe('track');
    // February 2026: at most 10 results per search
    expect(Number(url(0).searchParams.get('limit'))).toBeLessThanOrEqual(10);
    expect(new Headers(init(0).headers).get('authorization')).toBe('Bearer tok');
    expect(found).toEqual([
      {
        id: 't1',
        uri: 'spotify:track:t1',
        name: 'Sunny Day',
        artists: ['Jay Chou'],
        durationMs: 269_000,
        isrc: 'TWA530211003',
      },
    ]);
  });

  it('searches by title and artist with field filters', async () => {
    const { api, url } = setup(json({ tracks: { items: [] } }));
    await api.search('周杰倫', '晴天 "live"');
    expect(url(0).searchParams.get('q')).toBe('track:"晴天  live" artist:"周杰倫"');
  });

  it('creates the playlist under /me/playlists; anything but public stays private', async () => {
    const { api, url, init } = setup(json({ id: 'p1' }, 201), json({ id: 'p2' }, 201));
    expect(await api.create('My list', 'desc', 'unlisted')).toBe('p1');
    expect(url(0).pathname).toBe('/v1/me/playlists');
    expect(JSON.parse(init(0).body as string)).toEqual({
      name: 'My list',
      description: 'desc',
      public: false,
    });
    await api.create('My list', 'desc', 'public');
    expect(JSON.parse(init(1).body as string).public).toBe(true);
  });

  it('pages through the items already in a playlist, and finds it again by marker', async () => {
    const { api, url } = setup(
      json({ items: [{ item: { uri: 'spotify:track:a' } }, { item: null }], next: 'more' }),
      json({ items: [{ item: { uri: 'spotify:track:b' } }], next: null }),
      json({ items: [{ id: 'x', description: 'other' }], next: 'more' }),
      json({ items: [{ id: 'p9', description: '由 TrackPort 建立（TrackPort job j1）' }] }),
    );
    // The entry without a URI (a local file) keeps its place, so indexes line up
    expect((await api.items('p1')).map((e) => e.id)).toEqual([
      'spotify:track:a',
      'unknown:1',
      'spotify:track:b',
    ]);
    expect(url(0).pathname).toBe('/v1/playlists/p1/items');
    expect(url(1).searchParams.get('offset')).toBe('100');
    expect(await api.findByMarker('TrackPort job j1')).toBe('p9');
  });

  it('adds one track per call, skips a track Spotify rejects, and reports a deleted playlist', async () => {
    const { api, init } = setup(
      json({ snapshot_id: 's' }, 201),
      json({ error: { status: 400 } }, 400),
      json({ error: { status: 404 } }, 404),
    );
    expect(await api.add('p1', 'spotify:track:a', null)).toBe('added');
    expect(JSON.parse(init(0).body as string)).toEqual({ uris: ['spotify:track:a'] });
    expect(await api.add('p1', 'spotify:track:bad', null)).toBe('unavailable');
    await expect(api.items('gone')).rejects.toBeInstanceOf(PlaylistGone);
  });

  it('inserts at a position, removes by URI and moves with range_start / insert_before', async () => {
    const { api, url, init } = setup(
      json({ snapshot_id: 's' }, 201),
      json({ snapshot_id: 's' }),
      json({ snapshot_id: 's' }),
      json({ snapshot_id: 's' }),
    );
    const entry = { itemId: 'spotify:track:a', id: 'spotify:track:a' };
    await api.add('p1', 'spotify:track:a', 3);
    expect(JSON.parse(init(0).body as string)).toEqual({ uris: ['spotify:track:a'], position: 3 });
    await api.remove('p1', entry);
    expect(init(1).method).toBe('DELETE');
    expect(url(1).pathname).toBe('/v1/playlists/p1/items');
    expect(JSON.parse(init(1).body as string)).toEqual({ items: [{ uri: 'spotify:track:a' }] });
    // Up: lands right at the target. Down: insert_before counts positions before the move
    await api.move('p1', entry, 4, 1);
    expect(JSON.parse(init(2).body as string)).toEqual({ range_start: 4, insert_before: 1 });
    await api.move('p1', entry, 1, 4);
    expect(init(3).method).toBe('PUT');
    expect(JSON.parse(init(3).body as string)).toEqual({ range_start: 1, insert_before: 5 });
  });

  it('refreshes the token once on 401, then asks the user to reconnect', async () => {
    const { api, tokens } = setup(
      json({}, 401),
      json({ id: 'p1' }, 201),
      json({}, 401),
      json({}, 401),
    );
    expect(await api.create('n', 'd', 'private')).toBe('p1');
    expect(tokens.accessToken).toHaveBeenLastCalledWith('u1', { forceRefresh: true });
    await expect(api.create('n', 'd', 'private')).rejects.toMatchObject({
      code: 'spotify_reauthorize',
    });
  });

  it('pauses all Spotify work on a 429 until Retry-After, without calling Spotify again', async () => {
    const { api, fetchFn, redis } = setup(json({ error: {} }, 429, { 'retry-after': '30' }));
    const before = Date.now();
    const err = await api.search('a', 'b').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).service).toBe('spotify');
    expect((err as QuotaExhausted).until).toBeGreaterThanOrEqual(before + 30_000);
    expect(redis.store.get('ratelimit:spotify')).toBe(String((err as QuotaExhausted).until));

    // Another job (another client) sees the pause and does not send anything
    await expect(api.byIsrc('X')).rejects.toBeInstanceOf(QuotaExhausted);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('stops on QUOTA_EXCEEDED and on 403 instead of retrying', async () => {
    const { api } = setup(
      json({ error: { status: 429 }, reason: 'QUOTA_EXCEEDED' }, 429, { 'retry-after': '60' }),
      json({ error: { status: 403 } }, 403),
    );
    await expect(api.search('a', 'b')).rejects.toMatchObject({ code: 'spotify_quota' });
    const forbidden = await api.create('n', 'd', 'private').catch((e: unknown) => e);
    expect(forbidden).toBeInstanceOf(JobFailure);
    expect(forbidden).toMatchObject({ code: 'spotify_forbidden', refund: false });
  });
});
