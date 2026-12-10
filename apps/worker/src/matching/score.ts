import { containment, normalizeText } from './normalize.js';

export interface TrackQuery {
  artist: string | null;
  /**
   * Other names for the same performer (stage name, romanization, native script), from parsing
   * and MusicBrainz. 金泰亨's official MV only says "V", so matching needs every name
   */
  artistAliases: string[];
  title: string;
  /** Romanized or English titles: a video found by the fallback search uses one of these */
  titleAliases: string[];
  version: string | null;
  /** From MusicBrainz when known */
  durationMs: number | null;
}

export interface VideoCandidate {
  videoId: string;
  title: string;
  channel: string | null;
  durationMs: number | null;
  /** 0-based position in the search results */
  rank: number;
}

export interface ScoreBreakdown {
  score: number;
  title: number;
  artist: number;
  duration: number;
  versionPenalty: number;
  /** Fan re-uploads with subtitles or lyrics: same recording, but not what people look for */
  unofficialPenalty: number;
  bonus: number;
}

/**
 * At or above AUTO_ACCEPT the rule decides alone; between JUDGE and AUTO_ACCEPT, or when the top
 * two are too close, Claude arbitrates; below JUDGE the track goes to manual review.
 * Chosen from the eval threshold table (50 songs, 2026-12-09): at 0.75 the rule decides 90% of
 * the songs with 93.3% precision; 0.85 raises precision to 97.4% but decides only 76%.
 * Re-run `pnpm --filter @trackport/worker eval` (replay) after changing the scoring.
 */
export const THRESHOLDS = {
  autoAccept: 0.75,
  judge: 0.4,
  /** A runner-up this close to the top makes the rule's choice a coin flip */
  minMargin: 0.05,
} as const;

/**
 * Words that mark a different recording or a non-music upload: covers and remixes, live and TV
 * performances, fan cams, dance videos, karaoke. Found in the eval set: KTV versions, THE FIRST
 * TAKE sessions, fancams, performance videos and award-show clips all beat the official upload
 */
const VARIANT_WORDS = [
  'live',
  'cover',
  'covered',
  'remix',
  'karaoke',
  'ktv',
  'instrumental',
  'reaction',
  'acoustic',
  'piano',
  'nightcore',
  'sped up',
  'slowed',
  '8d',
  'the first take',
  'fancam',
  'performance video',
  'dance practice',
  'mirrored',
  'stage',
  'rehearsal',
  'concert',
  'tour',
  'awards',
  'clip',
  'shorts',
  'inkigayo',
  'music bank',
  '現場',
  '翻唱',
  '伴奏',
  '伴唱',
  '卡拉',
  '純音樂',
  '演唱會',
  '演唱会',
  '직캠',
  'カバー',
  '弾いてみた',
  '歌ってみた',
];

/** Signs of a fan re-upload: added subtitles or lyrics, fan edits */
const UNOFFICIAL_WORDS = [
  '中字',
  '中文字幕',
  '中文歌詞',
  '歌詞',
  '歌词',
  '繁中',
  '簡中',
  '韓中',
  '中韓',
  '日中',
  '中英',
  '字幕',
  '가사',
  'lyrics',
  'lyric',
  'pinyin',
  'eng sub',
  'engsub',
  'fmv',
  'fan made',
  'fanmade',
  'mashup',
];
const SUBBED = /(^|[^\p{L}])subs?(bed)?([^\p{L}]|$)/u;

/** An official music video: the version people usually mean */
const OFFICIAL_VIDEO = /official (music )?video|official (mv|m\/v)|\[mv\]|官方/;
/** Other official uploads (audio, visualizer, Topic and VEVO channels): right, but second choice */
const OFFICIAL_OTHER = /official (audio|visualizer|lyric video)/;

const OFFICIAL_VIDEO_BONUS = 0.15;
/** Slightly less than a video, so an official MV and its official audio do not tie */
const OFFICIAL_OTHER_BONUS = 0.12;
const UNOFFICIAL_PENALTY = 0.15;
/** Short uploads are clips, not the song */
const MIN_SONG_MS = 60_000;

/** The best possible raw score: all components full plus the video bonus and the rank bonus */
const MAX_RAW = 0.45 + 0.3 + 0.25 + OFFICIAL_VIDEO_BONUS + 0.05;

/**
 * Latin words only count as separate words ("live" must not match "Alive" or "Oliver");
 * CJK words are matched as substrings, since CJK titles have no spaces.
 */
function hasWord(text: string, word: string): boolean {
  if (!/^[a-z0-9 ]+$/.test(word)) return text.includes(word);
  return new RegExp(`(^|[^\\p{L}\\p{N}])${word}([^\\p{L}\\p{N}]|$)`, 'u').test(text);
}

/**
 * How well `name` appears in `text`, 0..1. Latin names of one or two characters ("V", "IU") only
 * count as a separate word: otherwise every title containing the letter v would match V.
 * Two-character CJK names (周深) keep plain containment, since CJK titles often have no spaces.
 */
function nameScore(name: string, text: string): number {
  const n = normalizeText(name);
  if (!n) return 0;
  if (n.length > 2 || !/^[a-z0-9]+$/.test(n)) return containment(name, text);
  const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`, 'u');
  return word.test(text.normalize('NFKC').toLowerCase()) ? 1 : 0;
}

function durationScore(expected: number | null, actual: number | null): number {
  // Unknown on either side: neither reward nor punish
  if (expected === null || actual === null) return 0.5;
  const diff = Math.abs(expected - actual) / 1000;
  if (diff <= 3) return 1;
  if (diff <= 10) return 0.8;
  if (diff <= 30) return 0.4;
  return 0;
}

/**
 * Rule-based score of one YouTube candidate, 0..1. Weighted: title 0.45, artist 0.3 (best of
 * every known name of the performer), duration 0.25. Minus a penalty when the video is a variant
 * (live, cover, fancam...) the user did not ask for, a short clip, or a fan re-upload with
 * subtitles or lyrics; plus a bonus for official uploads and a small one for search rank.
 * Divided by the best possible raw score instead of clamped, so strong candidates never tie at 1.
 */
export function scoreCandidate(track: TrackQuery, video: VideoCandidate): ScoreBreakdown {
  const haystack = `${video.title} ${video.channel ?? ''}`;
  const titles = [track.title, ...track.titleAliases];
  const title = Math.max(...titles.map((t) => containment(t, video.title)));
  const names = [track.artist, ...track.artistAliases].filter((n): n is string => !!n);
  const artist =
    names.length > 0
      ? Math.max(
          ...names.flatMap((n) => [nameScore(n, video.title), nameScore(n, video.channel ?? '')]),
        )
      : 0.5;
  const duration = durationScore(track.durationMs, video.durationMs);

  const lower = video.title.normalize('NFKC').toLowerCase();
  const wanted = normalizeText(track.version);
  // A word that is part of the song's own title ("Live Forever", "Stage") is not a variant
  const ownTitle = normalizeText(titles.join(' '));
  const variant = VARIANT_WORDS.find(
    (w) => hasWord(lower, w) && !ownTitle.includes(normalizeText(w)),
  );
  let versionPenalty = 0;
  if (variant && !(wanted && normalizeText(variant).includes(wanted))) versionPenalty = 0.3;
  // Asked for a version (live, remix...) the video does not mention: likely the wrong recording
  if (wanted && !normalizeText(haystack).includes(wanted)) {
    versionPenalty = Math.max(versionPenalty, 0.3);
  }
  if (video.durationMs !== null && video.durationMs < MIN_SONG_MS) {
    versionPenalty = Math.max(versionPenalty, 0.3);
  }

  // Two or more hashtags: a fan edit or a promo clip, not the song's own upload
  const hashtags = (video.title.match(/#[^\s#]+/g) ?? []).length;
  const unofficial =
    UNOFFICIAL_WORDS.some((w) => hasWord(lower, w)) || SUBBED.test(lower) || hashtags >= 2;
  const unofficialPenalty = unofficial ? UNOFFICIAL_PENALTY : 0;

  const channel = (video.channel ?? '').toLowerCase();
  const officialVideo = OFFICIAL_VIDEO.test(lower);
  const officialOther =
    OFFICIAL_OTHER.test(lower) ||
    channel.endsWith(' - topic') ||
    channel.includes('vevo') ||
    names.some((n) => nameScore(n, video.channel ?? '') === 1);
  const officialBonus = officialVideo
    ? OFFICIAL_VIDEO_BONUS
    : officialOther
      ? OFFICIAL_OTHER_BONUS
      : 0;
  const bonus = officialBonus + 0.05 * Math.max(0, 1 - video.rank / 5);

  const raw =
    0.45 * title + 0.3 * artist + 0.25 * duration - versionPenalty - unofficialPenalty + bonus;
  return {
    score: Math.round(Math.max(0, raw / MAX_RAW) * 1000) / 1000,
    title,
    artist,
    duration,
    versionPenalty,
    unofficialPenalty,
    bonus,
  };
}

export type RuleDecision =
  { kind: 'accept'; index: number } | { kind: 'judge' } | { kind: 'review'; index: number | null };

/** What the rule alone can decide, given candidates sorted best-first */
export function decide(scores: number[]): RuleDecision {
  const [top, second] = scores;
  if (top === undefined) return { kind: 'review', index: null };
  const margin = second === undefined ? 1 : top - second;
  if (top >= THRESHOLDS.autoAccept && margin >= THRESHOLDS.minMargin) {
    return { kind: 'accept', index: 0 };
  }
  if (top >= THRESHOLDS.judge) return { kind: 'judge' };
  return { kind: 'review', index: 0 };
}

/**
 * The semantic cache's exact check on a hit. Embeddings put "周杰倫 七里香" as close to
 * "周杰倫 稻香" as to "Jay Chou 七里香", and "All Too Well" next to "All Too Well (10 Minute
 * Version)", so a cached "this video is the song" verdict is reused only when:
 *   - the cached video's title names this request's title (or an alias) and carries no version
 *     marker the request lacks, and
 *   - the title of the request that was cached appears in this request's title or aliases, so a
 *     longer title ("bad guy (with Justin Bieber)") is not reused for a shorter one.
 * Measured with `pnpm --filter @trackport/worker scache:curve`; see eval/results/scache-curve-*.json.
 */
export function confirmsCachedVideo(
  track: TrackQuery,
  video: VideoCandidate,
  cachedTitles: string[],
): boolean {
  const b = scoreCandidate(track, video);
  if (b.title < CACHE_MIN_TITLE || b.versionPenalty !== 0) return false;
  const titles = [track.title, ...track.titleAliases];
  return cachedTitles.some((c) => titles.some((t) => containment(c, t) >= CACHE_MIN_TITLE));
}

/** Share of one title's characters the other must contain for a cache hit to count */
export const CACHE_MIN_TITLE = 0.5;
