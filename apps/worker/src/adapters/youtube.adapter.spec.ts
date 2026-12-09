import { describe, expect, it, vi } from 'vitest';
import { JobFailure, QuotaExhausted } from '../errors.js';
import {
  decodeEntities,
  parseIsoDuration,
  parsePlaylistLink,
  parseVideoId,
  songlinkUrl,
  YouTubeApi,
} from './youtube.adapter.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('decodeEntities', () => {
  it('decodes the escapes YouTube puts in snippet titles', () => {
    expect(decodeEntities('Don&#39;t Stop &amp; &quot;Go&quot; &#12354;')).toBe(
      `Don't Stop & "Go" あ`,
    );
  });
});

describe('parseVideoId', () => {
  it('reads the id from every link a user is likely to paste', () => {
    for (const input of [
      'dQw4w9WgXcQ',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
      'youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ?si=abc',
      'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RD',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      'https://www.youtube.com/embed/dQw4w9WgXcQ',
      '  https://www.youtube.com/live/dQw4w9WgXcQ  ',
    ]) {
      expect(parseVideoId(input), input).toBe('dQw4w9WgXcQ');
    }
  });

  it('refuses other sites, playlists and malformed ids', () => {
    for (const input of [
      'https://evil.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/playlist?list=PL123',
      'https://youtu.be/short',
      'hello world',
      '',
    ]) {
      expect(parseVideoId(input), input).toBeNull();
    }
  });
});

describe('parsePlaylistLink', () => {
  const id = 'PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf';

  it('finds the playlist in the links people copy', () => {
    for (const input of [
      `https://www.youtube.com/playlist?list=${id}`,
      `youtube.com/playlist?list=${id}&si=abc`,
      `https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=${id}&index=3`,
      `https://music.youtube.com/playlist?list=${id}`,
      `  ${id}  `,
    ]) {
      expect(parsePlaylistLink(input), input).toEqual({ playlistId: id });
    }
    const album = 'OLAK5uy_kZ3NFhYp8-hbQ4KlSRcEWXFjjvQNBMDWE';
    expect(parsePlaylistLink(`https://music.youtube.com/playlist?list=${album}`)).toEqual({
      playlistId: album,
    });
  });

  it('flags playlists the API cannot read, and ignores everything else', () => {
    for (const list of ['RDdQw4w9WgXcQ', 'LL', 'WL']) {
      const url = `https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=${list}`;
      expect(parsePlaylistLink(url), url).toEqual({ unsupported: true });
    }
    for (const input of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      `https://example.com/playlist?list=${id}`,
      `周杰倫 - 晴天\nhttps://www.youtube.com/playlist?list=${id}`,
      'PLAYLIST of my favourite songs',
    ]) {
      expect(parsePlaylistLink(input), input).toBeNull();
    }
  });
});

describe('parseIsoDuration', () => {
  it('reads the formats videos.list returns', () => {
    expect(parseIsoDuration('PT4M29S')).toBe(269_000);
    expect(parseIsoDuration('PT1H2M')).toBe(3_720_000);
    expect(parseIsoDuration('P0D')).toBeNull(); // live streams
    expect(parseIsoDuration('nonsense')).toBeNull();
  });
});

describe('YouTubeApi', () => {
  it('searches for up to N videos and decodes titles', async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      json({
        items: [
          { id: { videoId: 'v1' }, snippet: { title: 'A &amp; B', channelTitle: 'Ch' } },
          { id: {}, snippet: { title: 'a channel, not a video' } },
        ],
      }),
    );
    const hits = await new YouTubeApi('key', fetchFn).search('周杰倫 晴天', 5);

    const url = new URL(fetchFn.mock.calls[0]![0] as URL);
    expect(url.pathname).toBe('/youtube/v3/search');
    expect(url.searchParams.get('q')).toBe('周杰倫 晴天');
    expect(url.searchParams.get('maxResults')).toBe('5');
    expect(hits).toEqual([{ videoId: 'v1', title: 'A & B', channel: 'Ch' }]);
    expect(songlinkUrl('v1')).toBe('https://song.link/y/v1');
  });

  it('fetches durations for a batch of ids in one videos.list call', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValue(json({ items: [{ id: 'v1', contentDetails: { duration: 'PT3M' } }] }));
    const out = await new YouTubeApi('key', fetchFn).durations(['v1', 'v2']);
    expect(new URL(fetchFn.mock.calls[0]![0] as URL).searchParams.get('id')).toBe('v1,v2');
    expect(out).toEqual(new Map([['v1', 180_000]]));
  });

  it('reads one playlist page, skipping deleted and private entries', async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      json({
        nextPageToken: 'next',
        items: [
          {
            snippet: {
              title: 'Rock &amp; Roll',
              videoOwnerChannelTitle: 'Band - Topic',
              resourceId: { videoId: 'v1' },
            },
          },
          { snippet: { title: 'Deleted video', resourceId: { videoId: 'v2' } } },
          { snippet: { title: 'Private video', resourceId: { videoId: 'v3' } } },
        ],
      }),
    );
    const page = await new YouTubeApi('key', fetchFn).playlistPage('PLx', 'tok');

    const url = new URL(fetchFn.mock.calls[0]![0] as URL);
    expect(url.pathname).toBe('/youtube/v3/playlistItems');
    expect(url.searchParams.get('playlistId')).toBe('PLx');
    expect(url.searchParams.get('pageToken')).toBe('tok');
    expect(page).toEqual({
      items: [{ videoId: 'v1', title: 'Rock & Roll', channel: 'Band - Topic' }],
      nextPageToken: 'next',
    });
  });

  it("fails a missing or private playlist as the user's input, not as an outage", async () => {
    const api = (res: Response) => new YouTubeApi('key', vi.fn().mockResolvedValue(res));
    for (const [reason, status] of [
      ['playlistNotFound', 404],
      ['playlistItemsNotAccessible', 403],
    ] as const) {
      await expect(
        api(json({ error: { errors: [{ reason }] } }, status)).playlistPage('PLx', null),
      ).rejects.toMatchObject({ code: 'playlist_not_found', refund: false });
    }
  });

  it('turns a used-up quota into a wait, a bad key into a failure, and 5xx into a retry', async () => {
    const api = (res: Response) => new YouTubeApi('key', vi.fn().mockResolvedValue(res));
    const error = (reason: string, status: number) =>
      json({ error: { errors: [{ reason }] } }, status);

    await expect(api(error('quotaExceeded', 403)).search('x', 5)).rejects.toBeInstanceOf(
      QuotaExhausted,
    );
    await expect(api(error('keyInvalid', 400)).search('x', 5)).rejects.toMatchObject({
      code: 'youtube_unavailable',
    });
    const err = await api(error('backendError', 503))
      .search('x', 5)
      .catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(JobFailure);
    expect(err).not.toBeInstanceOf(QuotaExhausted);
  });
});
