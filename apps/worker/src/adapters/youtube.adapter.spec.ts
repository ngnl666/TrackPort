import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobFailure } from '../errors.js';
import { decodeEntities, songlinkUrl, YouTubeVideoSearch } from './video-search.js';

afterEach(() => vi.unstubAllGlobals());

describe('decodeEntities', () => {
  it('decodes the escapes YouTube puts in snippet titles', () => {
    expect(decodeEntities('Don&#39;t Stop &amp; &quot;Go&quot; &#12354;')).toBe(
      `Don't Stop & "Go" あ`,
    );
  });
});

describe('YouTubeVideoSearch', () => {
  it('asks for one video and returns the first hit, decoded', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [{ id: { videoId: 'v1' }, snippet: { title: 'A &amp; B', channelTitle: 'Ch' } }],
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const hit = await new YouTubeVideoSearch('key').first('周杰倫 晴天');

    const url = new URL(fetchMock.mock.calls[0]![0] as URL);
    expect(url.searchParams.get('q')).toBe('周杰倫 晴天');
    expect(url.searchParams.get('maxResults')).toBe('1');
    expect(url.searchParams.get('type')).toBe('video');
    expect(hit).toEqual({ videoId: 'v1', title: 'A & B', channel: 'Ch' });
    expect(songlinkUrl('v1')).toBe('https://song.link/y/v1');
  });

  it('returns null when nothing is found, and sorts API errors into retry or fail', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ items: [] }))));
    await expect(new YouTubeVideoSearch('key').first('x')).resolves.toBeNull();

    const respond = (status: number, reason: string) =>
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            new Response(JSON.stringify({ error: { errors: [{ reason }] } }), { status }),
          ),
      );
    const search = () => new YouTubeVideoSearch('key').first('x');

    respond(403, 'quotaExceeded');
    await expect(search()).rejects.toMatchObject({ code: 'youtube_quota_exceeded', refund: true });
    respond(400, 'keyInvalid');
    await expect(search()).rejects.toMatchObject({ code: 'youtube_unavailable' });
    respond(503, 'backendError');
    await expect(search()).rejects.not.toBeInstanceOf(JobFailure);
  });
});
