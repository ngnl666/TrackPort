import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRecordingFetch } from './recording-fetch.js';

afterEach(() => vi.unstubAllGlobals());

describe('createRecordingFetch', () => {
  it('records a response without secrets, then replays it with no network', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fixtures-'));
    const network = vi
      .fn()
      .mockResolvedValue(
        new Response('{"items":[1]}', { headers: { 'content-type': 'application/json' } }),
      );
    vi.stubGlobal('fetch', network);

    const url = 'https://www.googleapis.com/youtube/v3/search?q=x&key=SECRET';
    await createRecordingFetch('record', dir)(url);
    const [file] = readdirSync(join(dir, 'www.googleapis.com'));
    const saved = readFileSync(join(dir, 'www.googleapis.com', file!), 'utf8');
    expect(saved).not.toContain('SECRET');

    network.mockClear();
    // Same request with a different key and parameter order: still the same fixture
    const replayed = await createRecordingFetch(
      'replay',
      dir,
    )('https://www.googleapis.com/youtube/v3/search?key=OTHER&q=x');
    expect(network).not.toHaveBeenCalled();
    expect(await replayed.json()).toEqual({ items: [1] });
  });

  it('keys POST requests by body, and fails loudly on a missing fixture in replay', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fixtures-'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('a')));
    const rec = createRecordingFetch('record', dir);
    await rec('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{"n":1}' });

    const replay = createRecordingFetch('replay', dir);
    const hit = await replay('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body: '{"n":1}',
    });
    expect(await hit.text()).toBe('a');
    await expect(
      replay('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{"n":2}' }),
    ).rejects.toThrow(/No recorded response/);
  });
});
