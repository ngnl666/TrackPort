import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * live:   plain fetch (production)
 * record: real requests, and every response is saved as a fixture
 * replay: answers only from fixtures and never touches the network; a missing fixture throws
 * fill:   replay what is recorded, fetch and record only what is missing. After a prompt or
 *         dataset change only the new requests cost quota
 */
export type ExternalApiMode = 'live' | 'record' | 'replay' | 'fill';

/** DI token for the fetch every read-only external client shares */
export const HTTP_FETCH = Symbol.for('trackport.http-fetch');

/** Query parameters that carry secrets; dropped from fixture keys and saved URLs */
const SECRET_PARAMS = ['key', 'api_key', 'access_token'];

interface Fixture {
  method: string;
  url: string;
  status: number;
  contentType: string | null;
  body: string;
}

function sanitizedUrl(raw: string): string {
  const url = new URL(raw);
  for (const p of SECRET_PARAMS) url.searchParams.delete(p);
  url.searchParams.sort(); // parameter order must not change the key
  return url.toString();
}

async function bodyText(body: RequestInit['body']): Promise<string> {
  if (body === undefined || body === null) return '';
  if (typeof body === 'string') return body;
  return new Response(body).text();
}

/**
 * A fetch with the same signature, so the YouTube and MusicBrainz adapters and the Anthropic SDK
 * (via its `fetch` option) all record and replay the same way. Fixtures are keyed by method, URL
 * without secrets, and request body; headers (API keys) are never stored.
 */
export function createRecordingFetch(
  mode: ExternalApiMode,
  dir: string,
  /**
   * Called just before a request really goes to the network (not served from a fixture), with
   * its URL minus secrets. Scripts use it to count and cap live calls; throwing aborts the call
   */
  beforeNetwork?: (url: string) => void,
): typeof fetch {
  if (mode === 'live') return fetch;

  return async (input, init) => {
    const request = new Request(input, init);
    const body = await bodyText(init?.body);
    const url = sanitizedUrl(request.url);
    const key = createHash('sha256').update(`${request.method} ${url}\n${body}`).digest('hex');
    const host = new URL(url).hostname;
    const file = join(dir, host, `${key.slice(0, 24)}.json`);

    // Fixtures saved before transient failures were excluded may hold a 5xx: treat as missing
    const recorded = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Fixture) : null;
    const usable = recorded && recorded.status !== 429 && recorded.status < 500 ? recorded : null;
    if (usable && (mode === 'replay' || mode === 'fill')) {
      return new Response(usable.body, {
        status: usable.status,
        headers: usable.contentType ? { 'content-type': usable.contentType } : {},
      });
    }
    if (mode === 'replay') {
      throw new Error(`No recorded response for ${request.method} ${url} (expected ${file})`);
    }

    beforeNetwork?.(url);
    const res = await fetch(input, init);
    // Busy and rate-limited answers are transient: replaying them would freeze a failure that
    // the next record run could fix, so they pass through without becoming fixtures
    if (res.status === 429 || res.status >= 500) return res;
    const text = await res.text();
    const fixture: Fixture = {
      method: request.method,
      url,
      status: res.status,
      contentType: res.headers.get('content-type'),
      body: text,
    };
    mkdirSync(join(dir, host), { recursive: true });
    writeFileSync(file, JSON.stringify(fixture, null, 2) + '\n');
    return new Response(text, { status: res.status, headers: res.headers });
  };
}
