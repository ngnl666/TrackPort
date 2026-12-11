import { describe, expect, it, vi } from 'vitest';
import type { RedisRateLimiter } from '../matching/rate-limiter.js';
import { MusicBrainzApi, pickReleaseGroup } from './musicbrainz.adapter.js';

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

describe('pickReleaseGroup', () => {
  const release = (
    id: string,
    type: string,
    date: string,
    extra: { status?: string; secondary?: string[] } = {},
  ) => ({
    status: extra.status ?? 'Official',
    date,
    'release-group': { id, 'primary-type': type, 'secondary-types': extra.secondary ?? [] },
  });

  it('prefers the earliest official album, EP or single over compilations and live albums', () => {
    expect(
      pickReleaseGroup([
        release('hits', 'Album', '2001-01-01', { secondary: ['Compilation'] }),
        release('live', 'Album', '2002-01-01', { secondary: ['Live'] }),
        release('album', 'Album', '2004-08-03'),
        release('single', 'Single', '2004-07-01'),
        release('bootleg', 'Single', '2000-01-01', { status: 'Bootleg' }),
      ]),
    ).toBe('single');
  });

  it('takes a compilation when nothing else has the song, and null without releases', () => {
    expect(pickReleaseGroup([release('hits', 'Album', '', { secondary: ['Compilation'] })])).toBe(
      'hits',
    );
    expect(pickReleaseGroup(undefined)).toBeNull();
    expect(pickReleaseGroup([{ status: 'Official' }])).toBeNull();
  });
});

describe('pickReleaseGroup: covers that stand for the song', () => {
  const daftPunk = new Set(['daft-punk']);
  const rel = (id: string, title: string, artist?: { id: string; name: string }) => ({
    status: 'Official',
    title,
    'release-group': { id, 'primary-type': 'Album' },
    ...(artist && { 'artist-credit': [{ name: artist.name, artist: { id: artist.id } }] }),
  });

  it("skips other artists' releases, various-artists compilations and karaoke", () => {
    const releases = [
      rel('cover-ep', 'Undercover, Vol. 2', {
        id: 'stringdusters',
        name: 'The Infamous Stringdusters',
      }),
      rel('va', 'Hits 2013', {
        id: '89ad4ac3-39f7-470e-963a-56509c546377',
        name: 'Various Artists',
      }),
      rel('karaoke', 'Artist Karaoke Series', { id: 'daft-punk', name: 'Daft Punk' }),
      rel('ram', 'Random Access Memories'),
    ];
    expect(pickReleaseGroup(releases, daftPunk)).toBe('ram');
    // Nothing that fits: no album cover (the card uses the video thumbnail instead)
    expect(pickReleaseGroup(releases.slice(0, 3), daftPunk)).toBeNull();
  });
});

describe('MusicBrainzApi cover check', () => {
  it('skips release groups without a cover in the Cover Art Archive', async () => {
    const releases = [
      {
        status: 'Official',
        date: '2004-07-01',
        'release-group': { id: 'no-art', 'primary-type': 'Single' },
      },
      {
        status: 'Official',
        date: '2004-08-03',
        'release-group': { id: 'album', 'primary-type': 'Album' },
      },
    ];
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes('coverartarchive.org')) {
        expect(init?.method).toBe('HEAD');
        return new Response(null, { status: href.includes('no-art') ? 404 : 307 });
      }
      return new Response(
        JSON.stringify({ recordings: [{ id: 'r1', score: 100, title: '晴天', releases }] }),
      );
    });
    const found = await new MusicBrainzApi('ua', limiter, fetchFn as typeof fetch).findRecording(
      '周杰倫',
      '晴天',
    );
    expect(found!.releaseGroupMbid).toBe('album');
  });

  it('keeps the first release group when the archive cannot answer', async () => {
    const releases = [
      { status: 'Official', 'release-group': { id: 'first', 'primary-type': 'Album' } },
    ];
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('coverartarchive.org')) throw new Error('ECONNRESET');
      return new Response(
        JSON.stringify({ recordings: [{ id: 'r1', score: 100, title: '晴天', releases }] }),
      );
    });
    const found = await new MusicBrainzApi('ua', limiter, fetchFn as typeof fetch).findRecording(
      null,
      '晴天',
    );
    expect(found!.releaseGroupMbid).toBe('first');
  });
});
