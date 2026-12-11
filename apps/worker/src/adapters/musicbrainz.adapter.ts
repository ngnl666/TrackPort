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
  /** The album or single the song is known from, for its cover (pickReleaseGroup) */
  releaseGroupMbid: string | null;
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
    releases?: MbRelease[];
    'artist-credit'?: {
      name: string;
      artist?: { id?: string; name?: string; 'sort-name'?: string; aliases?: { name?: string }[] };
    }[];
  }[];
}

interface MbRelease {
  title?: string;
  status?: string;
  date?: string;
  /** Left out by MusicBrainz when it is the recording's own artist */
  'artist-credit'?: { name?: string; artist?: { id?: string } }[];
  'release-group'?: { id?: string; 'primary-type'?: string; 'secondary-types'?: string[] };
}

const MAIN_TYPES = new Set(['Album', 'Single', 'EP']);
const VARIOUS_ARTISTS = '89ad4ac3-39f7-470e-963a-56509c546377';
const NOT_THE_RECORD = /karaoke|卡拉\s*ok|伴奏|instrumental/i;

/**
 * A release whose cover can stand for the song: by the song's own artist (search results list
 * other artists' covers and tribute EPs too), not a various-artists compilation, not karaoke
 */
function coverFits(release: MbRelease, artistIds: Set<string>): boolean {
  const credits = release['artist-credit'] ?? [];
  const ids = credits.map((c) => c.artist?.id).filter((id): id is string => !!id);
  if (ids.includes(VARIOUS_ARTISTS) || credits.some((c) => c.name === '群星')) return false;
  if (ids.length > 0 && artistIds.size > 0 && !ids.some((id) => artistIds.has(id))) return false;
  return !NOT_THE_RECORD.test(release.title ?? '');
}

/**
 * The release group a listener knows the song from, for its cover: official before bootleg,
 * an album, EP or single before compilations and live albums, then the earliest. The search
 * already returns the releases, so the cover costs no extra request
 */
export function rankReleaseGroups(
  releases: MbRelease[] = [],
  artistIds: Set<string> = new Set(),
): string[] {
  const rank = (r: MbRelease) => {
    const group = r['release-group']!;
    return [
      r.status === 'Official' ? '0' : '1',
      MAIN_TYPES.has(group['primary-type'] ?? '') && !group['secondary-types']?.length ? '0' : '1',
      r.date || '9999',
    ].join('|');
  };
  const ids = releases
    .filter((r) => r['release-group']?.id && coverFits(r, artistIds))
    .sort((a, b) => rank(a).localeCompare(rank(b)))
    .map((r) => r['release-group']!.id!);
  return [...new Set(ids)];
}

/** The best-ranked release group, art or not */
export const pickReleaseGroup = (releases?: MbRelease[], artistIds?: Set<string>) =>
  rankReleaseGroups(releases, artistIds)[0] ?? null;

/** Release groups checked for a cover per new song (HEAD requests, no image downloaded) */
const COVER_CHECKS = 3;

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
      releaseGroupMbid: await this.withCover(
        rankReleaseGroups(
          best.releases,
          new Set(
            (best['artist-credit'] ?? [])
              .map((a) => a.artist?.id)
              .filter((id): id is string => !!id),
          ),
        ),
      ),
    };
  }

  /** The cover's release group of a known recording (backfilling songs stored before covers) */
  async releaseGroupOf(mbid: string): Promise<string | null> {
    const url = new URL(`https://musicbrainz.org/ws/2/recording/${encodeURIComponent(mbid)}`);
    url.search = new URLSearchParams({
      inc: 'releases+release-groups+artist-credits',
      fmt: 'json',
    }).toString();
    await this.limiter.acquire('musicbrainz', INTERVAL_MS);
    const res = await this.fetchFn(url, {
      headers: { 'user-agent': this.userAgent, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`MusicBrainz lookup failed: ${res.status}`);
    const body = (await res.json()) as {
      releases?: MbRelease[];
      'artist-credit'?: { artist?: { id?: string } }[];
    };
    const artistIds = new Set(
      (body['artist-credit'] ?? []).map((a) => a.artist?.id).filter((id): id is string => !!id),
    );
    return this.withCover(rankReleaseGroups(body.releases, artistIds));
  }

  /**
   * The best-ranked release group that has a front cover in the Cover Art Archive, so cards
   * never try a missing image (a 404 and a flash before the thumbnail). Checked once per new
   * song, then stored with it. When the archive cannot answer, the first one is kept and the
   * page falls back to the video thumbnail if needed
   */
  private async withCover(groups: string[]): Promise<string | null> {
    for (const id of groups.slice(0, COVER_CHECKS)) {
      try {
        const res = await this.fetchFn(
          `https://coverartarchive.org/release-group/${id}/front-250`,
          { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5_000) },
        );
        if (res.status === 404) continue;
        return id; // 307 to the image, or the archive is down: keep it
      } catch {
        return id;
      }
    }
    return null;
  }
}
