import { describe, expect, it, vi } from 'vitest';
import { JobFailure, QuotaExhausted } from '../errors.js';
import { decodeEntities, parseIsoDuration, songlinkUrl, YouTubeApi } from './youtube.adapter.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('decodeEntities', () => {
  it('decodes the escapes YouTube puts in snippet titles', () => {
    expect(decodeEntities('Don&#39;t Stop &amp; &quot;Go&quot; &#12354;')).toBe(
      `Don't Stop & "Go" あ`,
    );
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
