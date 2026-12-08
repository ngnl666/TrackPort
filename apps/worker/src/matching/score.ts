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
 * Initial values, to be tuned against the labelled eval set (the eval script prints accuracy and
 * coverage at each threshold). At or above AUTO_ACCEPT the rule decides alone; between JUDGE and
 * AUTO_ACCEPT, or when the top two are too close, Claude arbitrates; below JUDGE the track goes
 * to manual review.
 */
export const THRESHOLDS = {
  autoAccept: 0.75,
  judge: 0.4,
  /** A runner-up this close to the top makes the rule's choice a coin flip */
  minMargin: 0.05,
} as const;

/** Words that mark a different recording than the original */
const VARIANT_WORDS = [
  'live',
  'cover',
  'remix',
  'karaoke',
  'instrumental',
  'reaction',
  'acoustic',
  'piano',
  'nightcore',
  'sped up',
  'slowed',
  '8d',
  '現場',
  '翻唱',
  '伴奏',
  '純音樂',
  '演唱會',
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
  '繁中',
  '簡中',
  '韓中',
  '中韓',
  '日中',
  '中英',
  '字幕',
  'lyrics',
  'lyric',
  'eng sub',
  'engsub',
  'fmv',
  'fan made',
  'fanmade',
  'mashup',
];
const SUBBED = /(^|[^\p{L}])subs?(bed)?([^\p{L}]|$)/u;

/** Only official uploads say these; worth as much as the fan-upload penalty takes away */
const OFFICIAL_TITLE =
  /official (music )?video|official (mv|m\/v|audio|visualizer|lyric video)|官方/;

const OFFICIAL_BONUS = 0.15;
const UNOFFICIAL_PENALTY = 0.15;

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
 * (live, cover...) the user did not ask for, or a fan re-upload with subtitles or lyrics; plus a
 * bonus for official uploads and a small one for search rank.
 */
export function scoreCandidate(track: TrackQuery, video: VideoCandidate): ScoreBreakdown {
  const haystack = `${video.title} ${video.channel ?? ''}`;
  const title = Math.max(
    ...[track.title, ...track.titleAliases].map((t) => containment(t, video.title)),
  );
  const names = [track.artist, ...track.artistAliases].filter((n): n is string => !!n);
  const artist =
    names.length > 0
      ? Math.max(
          ...names.flatMap((n) => [nameScore(n, video.title), nameScore(n, video.channel ?? '')]),
        )
      : 0.5;
  const duration = durationScore(track.durationMs, video.durationMs);

  const wanted = normalizeText(track.version);
  const lower = video.title.toLowerCase();
  const variant = VARIANT_WORDS.find((w) => lower.includes(w));
  let versionPenalty = 0;
  if (variant && !(wanted && normalizeText(variant).includes(wanted))) versionPenalty = 0.3;
  // Asked for a version (live, acoustic...) the video does not mention
  if (wanted && !normalizeText(haystack).includes(wanted)) {
    versionPenalty = Math.max(versionPenalty, 0.15);
  }

  const unofficial = UNOFFICIAL_WORDS.some((w) => lower.includes(w)) || SUBBED.test(lower);
  const unofficialPenalty = unofficial ? UNOFFICIAL_PENALTY : 0;

  const channel = (video.channel ?? '').toLowerCase();
  const official =
    channel.endsWith(' - topic') ||
    channel.includes('vevo') ||
    OFFICIAL_TITLE.test(lower) ||
    names.some((n) => nameScore(n, video.channel ?? '') === 1);
  const bonus = (official ? OFFICIAL_BONUS : 0) + 0.05 * Math.max(0, 1 - video.rank / 5);

  const raw =
    0.45 * title + 0.3 * artist + 0.25 * duration - versionPenalty - unofficialPenalty + bonus;
  return {
    score: Math.round(Math.min(1, Math.max(0, raw)) * 1000) / 1000,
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
