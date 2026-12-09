import type { RedisRateLimiter } from '../matching/rate-limiter.js';

export interface Recording {
  mbid: string;
  title: string;
  artist: string;
  /** Every name MusicBrainz gives the performers: credited name, artist name, sort name, aliases */
  artistNames: string[];
  durationMs: number | null;
  /** First ISRC when MusicBrainz knows one; the same recording has the same ISRC everywhere */
  isrc: string | null;
  /** MusicBrainz search score, 0..100 */
  score: number;
}

export interface MusicBrainzClient {
  /** Best recording for artist + title, or null when nothing scores high enough */
  findRecording(artist: string | null, title: string): Promise<Recording | null>;
}

export const MUSICBRAINZ_CLIENT = Symbol.for('trackport.musicbrainz-client');

/** Below this MusicBrainz search score the hit is more likely a different song */
const MIN_SCORE = 90;
/** Tied top recordings whose lengths differ more than this are different versions */
const LENGTH_SPREAD_MS = 10_000;
/** Pause before the single retry of a 503 */
const RETRY_AFTER_MS = 2_000;
/** MusicBrainz allows about one request per second per client */
const INTERVAL_MS = 1_100;

interface SearchResponse {
  recordings?: {
    id: string;
    score: number;
    title: string;
    length?: number | null;
    isrcs?: string[];
    'artist-credit'?: {
      name: string;
      artist?: { name?: string; 'sort-name'?: string; aliases?: { name?: string }[] };
    }[];
  }[];
}

/** Lucene phrase query; quotes and backslashes in titles must not break out of the phrase */
const phrase = (s: string) => `"${s.replace(/[\\"]/g, '\\$&')}"`;

/**
 * MusicBrainz recording search. Requests go through a shared 1 req/s limiter, and MusicBrainz
 * asks every client to send a User-Agent with contact details, so the adapter is only built
 * when MUSICBRAINZ_CONTACT is set.
 */
export class MusicBrainzApi implements MusicBrainzClient {
  constructor(
    private readonly userAgent: string,
    private readonly limiter: RedisRateLimiter,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async findRecording(artist: string | null, title: string): Promise<Recording | null> {
    const query = artist
      ? `recording:${phrase(title)} AND artist:${phrase(artist)}`
      : `recording:${phrase(title)}`;
    const url = new URL('https://musicbrainz.org/ws/2/recording');
    url.search = new URLSearchParams({ query, fmt: 'json', limit: '5' }).toString();

    const request = async () => {
      await this.limiter.acquire('musicbrainz', INTERVAL_MS);
      return this.fetchFn(url, {
        headers: { 'user-agent': this.userAgent, accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
    };
    let res = await request();
    // MusicBrainz answers 503 when it is busy or the client goes too fast (about a third of
    // the lookups in the first eval run); one retry after a pause recovers most of them
    if (res.status === 503) {
      await new Promise((r) => setTimeout(r, RETRY_AFTER_MS));
      res = await request();
    }
    if (!res.ok) throw new Error(`MusicBrainz search failed: ${res.status}`);
    const body = (await res.json()) as SearchResponse;

    const recordings = body.recordings ?? [];
    const best = recordings.find((r) => r.score >= MIN_SCORE);
    if (!best) return null;
    // One song often has several equally scored recordings (studio, live, radio edit) with
    // different lengths, e.g. 晴天: 316 s, 270 s and 262 s. Using the first one's length would
    // punish the official video, so the length only counts when the tied recordings agree
    const lengths = recordings
      .filter((r) => r.score === best.score && typeof r.length === 'number')
      .map((r) => r.length!);
    const agreed =
      lengths.length > 0 && Math.max(...lengths) - Math.min(...lengths) <= LENGTH_SPREAD_MS;
    return {
      mbid: best.id,
      title: best.title,
      artist: (best['artist-credit'] ?? []).map((a) => a.name).join(', '),
      artistNames: [
        ...new Set(
          (best['artist-credit'] ?? []).flatMap((a) => [
            a.name,
            a.artist?.name,
            a.artist?.['sort-name'],
            ...(a.artist?.aliases ?? []).map((x) => x.name),
          ]),
        ),
      ].filter((n): n is string => !!n),
      durationMs: agreed ? (best.length ?? null) : null,
      isrc: best.isrcs?.[0] ?? null,
      score: best.score,
    };
  }
}
