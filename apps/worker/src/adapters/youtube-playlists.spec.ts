import { describe, expect, it, vi } from 'vitest';
import { JobFailure, QuotaExhausted } from '../errors.js';
import type { AccessTokenSource } from '../oauth/google-tokens.js';
import { PlaylistGone, YouTubePlaylistApi } from './youtube-playlists.js';

const errorBody = (status: number, reason: string) =>
  new Response(JSON.stringify({ error: { errors: [{ reason }] } }), { status });

function setup(...responses: Response[]) {
  const fetchFn = vi.fn<typeof fetch>();
  for (const r of responses) fetchFn.mockResolvedValueOnce(r);
  const tokens: AccessTokenSource = {
    accessToken: vi.fn(async (_u, opts) => (opts?.forceRefresh ? 'fresh' : 'stale')),
  };
  return { api: new YouTubePlaylistApi('u1', tokens, fetchFn), fetchFn, tokens };
}

describe('YouTubePlaylistApi', () => {
  it('refreshes the token once on 401 and retries', async () => {
    const { api, fetchFn } = setup(new Response('', { status: 401 }), Response.json({ id: 'PL1' }));
    await expect(api.create('t', 'd', 'private')).resolves.toBe('PL1');
    const auth = fetchFn.mock.calls.map((c) => new Headers(c[1]?.headers).get('authorization'));
    expect(auth).toEqual(['Bearer stale', 'Bearer fresh']);
  });

  it('asks the user to reconnect when the token stays rejected or lacks the scope', async () => {
    const twice = setup(new Response('', { status: 401 }), new Response('', { status: 401 }));
    await expect(twice.api.create('t', 'd', 'private')).rejects.toMatchObject({
      code: 'youtube_reauthorize',
    });
    const scope = setup(errorBody(403, 'insufficientPermissions'));
    await expect(scope.api.items('PL1')).rejects.toMatchObject({ code: 'youtube_reauthorize' });
  });

  it('tells the user to create a YouTube channel when the account has none', async () => {
    const find = setup(errorBody(404, 'channelNotFound'));
    await expect(find.api.findByMarker('m')).rejects.toMatchObject({ code: 'youtube_no_channel' });
    const create = setup(errorBody(403, 'playlistForbidden'));
    await expect(create.api.create('t', 'd', 'private')).rejects.toMatchObject({
      code: 'youtube_no_channel',
    });
    // On an existing playlist the same reason means something else: keep the generic failure
    const add = setup(errorBody(403, 'playlistForbidden'));
    await expect(add.api.add('PL1', 'v1', null)).rejects.toMatchObject({
      code: 'export_unavailable',
    });
  });

  it('waits for the quota instead of failing', async () => {
    const { api } = setup(errorBody(403, 'quotaExceeded'));
    await expect(api.add('PL1', 'v1', null)).rejects.toBeInstanceOf(QuotaExhausted);
  });

  it('reports a deleted playlist and skips a deleted video', async () => {
    const gone = setup(errorBody(404, 'playlistNotFound'));
    await expect(gone.api.items('PL1')).rejects.toBeInstanceOf(PlaylistGone);
    const video = setup(errorBody(404, 'videoNotFound'));
    await expect(video.api.add('PL1', 'v1', null)).resolves.toBe('unavailable');
  });

  it('retries 5xx through BullMQ but not requests YouTube will keep refusing', async () => {
    const outage = setup(new Response('backendError', { status: 503 }));
    const err = await outage.api.add('PL1', 'v1', null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(JobFailure);
    const refused = setup(errorBody(400, 'invalidValue'));
    await expect(refused.api.add('PL1', 'v1', null)).rejects.toBeInstanceOf(JobFailure);
  });

  it('reads every page of the playlist, in playlist order', async () => {
    const item = (id: string, videoId: string, position: number) => ({
      id,
      snippet: { position, resourceId: { videoId } },
    });
    const { api } = setup(
      Response.json({ items: [item('i1', 'a', 1), item('i0', 'c', 0)], nextPageToken: 'p2' }),
      Response.json({ items: [item('i2', 'b', 2)] }),
    );
    await expect(api.items('PL1')).resolves.toEqual([
      { itemId: 'i0', id: 'c' },
      { itemId: 'i1', id: 'a' },
      { itemId: 'i2', id: 'b' },
    ]);
  });

  it('inserts at a position, deletes and moves playlist items', async () => {
    const { api, fetchFn } = setup(
      Response.json({ id: 'i9' }),
      Response.json({ id: 'i9' }),
      new Response(null, { status: 204 }),
      errorBody(404, 'playlistItemNotFound'),
      Response.json({ id: 'i1' }),
    );
    const sent = (n: number) => {
      const [url, init] = fetchFn.mock.calls[n]!;
      return {
        method: init?.method,
        url: new URL(url as URL),
        body: init?.body ? JSON.parse(init.body as string) : undefined,
      };
    };
    await api.add('PL1', 'v1', 2);
    expect(sent(0).body.snippet).toMatchObject({ playlistId: 'PL1', position: 2 });
    // At the end: no position, which would need a hand-sorted playlist
    await api.add('PL1', 'v1', null);
    expect(sent(1).body.snippet).not.toHaveProperty('position');
    await api.remove('PL1', { itemId: 'i1', id: 'a' });
    expect(sent(2)).toMatchObject({ method: 'DELETE' });
    expect(sent(2).url.searchParams.get('id')).toBe('i1');
    // Already gone: nothing to do
    await expect(api.remove('PL1', { itemId: 'i1', id: 'a' })).resolves.toBeUndefined();
    await api.move('PL1', { itemId: 'i1', id: 'a' }, 4, 0);
    expect(sent(4)).toMatchObject({
      method: 'PUT',
      body: { id: 'i1', snippet: { playlistId: 'PL1', resourceId: { videoId: 'a' }, position: 0 } },
    });
  });

  it('explains when the playlist is not sorted by hand', async () => {
    const { api } = setup(errorBody(400, 'manualSortRequired'));
    await expect(api.move('PL1', { itemId: 'i1', id: 'a' }, 1, 0)).rejects.toMatchObject({
      code: 'youtube_manual_sort',
    });
  });

  it('finds the playlist an earlier attempt created by the marker in its description', async () => {
    const { api } = setup(
      Response.json({
        items: [
          { id: 'PLx', snippet: { description: 'mine' } },
          { id: 'PLy', snippet: { description: '由 TrackPort 建立（TrackPort job 42）' } },
        ],
      }),
    );
    await expect(api.findByMarker('TrackPort job 42')).resolves.toBe('PLy');
  });
});
