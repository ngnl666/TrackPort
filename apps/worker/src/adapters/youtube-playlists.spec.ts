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
    await expect(scope.api.videoIds('PL1')).rejects.toMatchObject({ code: 'youtube_reauthorize' });
  });

  it('waits for the quota instead of failing', async () => {
    const { api } = setup(errorBody(403, 'quotaExceeded'));
    await expect(api.add('PL1', 'v1')).rejects.toBeInstanceOf(QuotaExhausted);
  });

  it('reports a deleted playlist and skips a deleted video', async () => {
    const gone = setup(errorBody(404, 'playlistNotFound'));
    await expect(gone.api.videoIds('PL1')).rejects.toBeInstanceOf(PlaylistGone);
    const video = setup(errorBody(404, 'videoNotFound'));
    await expect(video.api.add('PL1', 'v1')).resolves.toBe('unavailable');
  });

  it('retries 5xx through BullMQ but not requests YouTube will keep refusing', async () => {
    const outage = setup(new Response('backendError', { status: 503 }));
    const err = await outage.api.add('PL1', 'v1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(JobFailure);
    const refused = setup(errorBody(400, 'invalidValue'));
    await expect(refused.api.add('PL1', 'v1')).rejects.toBeInstanceOf(JobFailure);
  });

  it('reads every page of the playlist', async () => {
    const { api } = setup(
      Response.json({ items: [{ contentDetails: { videoId: 'a' } }], nextPageToken: 'p2' }),
      Response.json({ items: [{ contentDetails: { videoId: 'b' } }] }),
    );
    await expect(api.videoIds('PL1')).resolves.toEqual(new Set(['a', 'b']));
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
