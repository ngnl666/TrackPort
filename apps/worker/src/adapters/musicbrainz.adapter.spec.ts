import { describe, expect, it, vi } from 'vitest';
import type { RedisRateLimiter } from '../matching/rate-limiter.js';
import { MusicBrainzApi } from './musicbrainz.adapter.js';

const limiter = { acquire: vi.fn().mockResolvedValue(undefined) } as unknown as RedisRateLimiter;
const credit = [
  {
    name: '周杰倫',
    artist: { name: '周杰倫', 'sort-name': 'Chou, Jay', aliases: [{ name: 'Jay Chou' }] },
  },
];
const api = (recordings: unknown[]) =>
  new MusicBrainzApi(
    'TrackPort/test ( test@example.com )',
    limiter,
    vi.fn().mockResolvedValue(new Response(JSON.stringify({ recordings }))),
  );

describe('MusicBrainzApi', () => {
  it('returns the best recording with its ISRC and every name of the artist', async () => {
    const rec = await api([
      {
        id: 'a',
        score: 100,
        title: '晴天',
        length: 269_746,
        isrcs: ['TWK970300503'],
        'artist-credit': credit,
      },
    ]).findRecording('周杰倫', '晴天');
    expect(rec).toMatchObject({ mbid: 'a', isrc: 'TWK970300503', durationMs: 269_746 });
    expect(rec!.artistNames).toEqual(['周杰倫', 'Chou, Jay', 'Jay Chou']);
  });

  // Real response for 晴天: three recordings all scored 100, lengths 316 s, 270 s and 262 s
  it('drops the length when equally scored recordings disagree on it', async () => {
    const rec = await api([
      { id: 'a', score: 100, title: '晴天', length: 316_000, 'artist-credit': credit },
      { id: 'b', score: 100, title: '晴天', length: 269_746, 'artist-credit': credit },
      { id: 'c', score: 100, title: '晴天', length: 262_000, 'artist-credit': credit },
    ]).findRecording('周杰倫', '晴天');
    expect(rec).toMatchObject({ mbid: 'a', durationMs: null });
  });

  it('retries once when MusicBrainz is busy (503)', async () => {
    vi.useFakeTimers();
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            recordings: [{ id: 'a', score: 100, title: '晴天', 'artist-credit': credit }],
          }),
        ),
      );
    const pending = new MusicBrainzApi('ua', limiter, fetchFn).findRecording('周杰倫', '晴天');
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toMatchObject({ mbid: 'a' });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('ignores weak hits and waits for the shared rate limiter', async () => {
    const weak = api([{ id: 'x', score: 60, title: '晴天', 'artist-credit': credit }]);
    await expect(weak.findRecording('周杰倫', '晴天')).resolves.toBeNull();
    expect(limiter.acquire).toHaveBeenCalledWith('musicbrainz', 1_100);
  });
});
