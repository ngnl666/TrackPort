import { describe, expect, it } from 'vitest';
import { aliasKey, containment, normalizeText } from './normalize.js';
import { decide, scoreCandidate, THRESHOLDS, type VideoCandidate } from './score.js';

describe('normalizeText / aliasKey', () => {
  it('ignores width, case, punctuation and video decorations', () => {
    expect(normalizeText('ＢＯＨＥＭＩＡＮ  Rhapsody!')).toBe('bohemianrhapsody');
    expect(normalizeText('晴天【Official MV】')).toBe('晴天');
    expect(normalizeText('夜に駆ける (Official Music Video)')).toBe('夜に駆ける');
    expect(normalizeText('Stay feat. Justin Bieber')).toBe('stay');
  });

  it('gives two spellings of one song the same mapping key', () => {
    expect(aliasKey('周杰倫', '晴天 (Official MV)')).toBe(aliasKey(' 周杰倫 ', '晴天'));
    expect(aliasKey(null, 'Yesterday')).toBe('|yesterday');
  });
});

describe('containment', () => {
  it('is 1 when the needle appears in a longer video title', () => {
    expect(containment('晴天', '周杰倫 Jay Chou【晴天 Sunny Day】Official MV')).toBe(1);
  });

  it('gives partial credit through bigrams, and none for unrelated text', () => {
    expect(containment('Bohemian Rhapsody', 'Queen – Bohemian Rhapsodie')).toBeGreaterThan(0.6);
    expect(containment('晴天', 'Taylor Swift - Anti-Hero')).toBe(0);
  });
});

const video = (over: Partial<VideoCandidate>): VideoCandidate => ({
  videoId: 'v',
  title: '',
  channel: null,
  durationMs: null,
  rank: 0,
  ...over,
});
const track = {
  artist: '周杰倫',
  artistAliases: [],
  title: '晴天',
  titleAliases: [],
  version: null,
  durationMs: 269_000,
};

describe('scoreCandidate', () => {
  it('rates the official video above a cover and a live version', () => {
    const official = scoreCandidate(
      track,
      video({
        title: '周杰倫 Jay Chou【晴天】Official MV',
        channel: '杰威爾音樂 JVR Music',
        durationMs: 270_000,
      }),
    );
    const cover = scoreCandidate(
      track,
      video({
        title: '晴天 - 周杰倫 (cover by Someone)',
        channel: 'Someone',
        durationMs: 250_000,
        rank: 1,
      }),
    );
    const live = scoreCandidate(
      track,
      video({ title: '周杰倫 晴天 Live 演唱會', channel: 'Fans', durationMs: 320_000, rank: 2 }),
    );
    expect(official.score).toBeGreaterThanOrEqual(THRESHOLDS.autoAccept);
    expect(cover.score).toBeLessThan(official.score - 0.2);
    expect(live.score).toBeLessThan(official.score - 0.2);
  });

  it('does not penalise the live version when the user asked for it', () => {
    const asked = { ...track, version: 'live' };
    const live = scoreCandidate(asked, video({ title: '周杰倫 晴天 Live', channel: 'x' }));
    expect(live.versionPenalty).toBe(0);
    const studio = scoreCandidate(asked, video({ title: '周杰倫 晴天 Official MV', channel: 'x' }));
    expect(studio.versionPenalty).toBeGreaterThan(0);
  });

  it('uses duration when both sides know it, and stays neutral when not', () => {
    const near = scoreCandidate(track, video({ title: '晴天 周杰倫', durationMs: 271_000 }));
    const far = scoreCandidate(track, video({ title: '晴天 周杰倫', durationMs: 600_000 }));
    const unknown = scoreCandidate(track, video({ title: '晴天 周杰倫' }));
    expect(near.duration).toBe(1);
    expect(far.duration).toBe(0);
    expect(unknown.duration).toBe(0.5);
  });
});

// Reported case: the fan re-upload with Chinese subtitles beat the official MV, because the
// official MV names the artist only by stage name ("V") and nothing penalised the subtitles
describe('scoreCandidate: 金泰亨 – Love Me Again', () => {
  const fanSub = video({
    videoId: 'vnqnl1wLW-M',
    title: 'Love Me Again (中文歌詞) 防彈少年團 BTS V Taehyung 金泰亨 MV Layover 中字 #김태형 #뷔',
    channel: '好萊塢大嘴巴',
    durationMs: 194_000,
    rank: 0,
  });
  const officialMv = video({
    videoId: 'HYzyRHAHJl8',
    title: "V 'Love Me Again' Official MV",
    channel: 'HYBE LABELS',
    durationMs: 198_000,
    rank: 1,
  });
  const lyricVideo = video({
    videoId: 'GpRf2zufCCg',
    title: '[韓繁中字歌詞] V(뷔) - Love Me Again',
    channel: 'Aaliyah in Lyrics',
    durationMs: 184_000,
    rank: 2,
  });
  const ranked = (aliases: string[]) => {
    const q = {
      artist: '金泰亨',
      artistAliases: aliases,
      title: 'Love me again',
      titleAliases: [],
      version: null,
      durationMs: null,
    };
    return [fanSub, officialMv, lyricVideo]
      .map((v) => ({ id: v.videoId, ...scoreCandidate(q, v) }))
      .sort((a, b) => b.score - a.score);
  };

  it('picks the official MV once parsing knows the stage name', () => {
    const list = ranked(['V', 'Kim Taehyung', '뷔']);
    expect(list[0]!.id).toBe('HYzyRHAHJl8');
    expect(decide(list.map((x) => x.score))).toEqual({ kind: 'accept', index: 0 });
  });

  it('penalises fan uploads with subtitles or lyrics', () => {
    const list = ranked(['V']);
    expect(list.find((x) => x.id === 'vnqnl1wLW-M')!.unofficialPenalty).toBeGreaterThan(0);
    expect(list.find((x) => x.id === 'GpRf2zufCCg')!.unofficialPenalty).toBeGreaterThan(0);
    expect(list.find((x) => x.id === 'HYzyRHAHJl8')!.unofficialPenalty).toBe(0);
  });

  it('never auto-accepts the fan upload, even without the stage name', () => {
    // Without aliases the two are close, so the rule hands the choice to Claude
    const list = ranked([]);
    const verdict = decide(list.map((x) => x.score));
    expect(verdict.kind === 'accept' && list[0]!.id === 'vnqnl1wLW-M').toBe(false);
  });

  it('matches a one-letter stage name only as a separate word', () => {
    const q = {
      artist: null,
      artistAliases: ['V'],
      title: 'Lover',
      titleAliases: [],
      version: null,
      durationMs: null,
    };
    expect(scoreCandidate(q, video({ title: 'Taylor Swift - Lover', channel: 'x' })).artist).toBe(
      0,
    );
    expect(scoreCandidate(q, video({ title: "V 'Lover'", channel: 'x' })).artist).toBe(1);
  });
});

// Reported case: the Data API returns nothing for "丸ノ内サディスティック" (with any artist name,
// safeSearch on or off), so the fallback searches the romanized title. These are the real
// results of "Sheena Ringo Marunouchi Sadistic"; they must score on the title alias
describe('scoreCandidate: 椎名林檎 – 丸ノ内サディスティック (romanized fallback)', () => {
  const results = [
    video({
      videoId: '4tlUwgtgdZA',
      title: 'Marunouchi Sadistic',
      channel: 'Sheena Ringo - Topic',
      rank: 0,
    }),
    video({ videoId: '6vSXA52L_cw', title: '丸の内サディステック', channel: 'isfe', rank: 1 }),
    video({
      videoId: 'jcLfLV0s8BM',
      title: '🌃도쿄는 사랑해도 아무것도 없어🎸💔Marunouchi Sadistic [가사해석]',
      channel: 'Onsu 온수',
      rank: 2,
    }),
  ];
  const ranked = (titleAliases: string[]) => {
    const q = {
      artist: 'Sheena Ringo',
      artistAliases: ['椎名林檎', 'Ringo Sheena'],
      title: '丸ノ内サディスティック',
      titleAliases,
      version: null,
      durationMs: null,
    };
    return results
      .map((v) => ({ id: v.videoId, ...scoreCandidate(q, v) }))
      .sort((a, b) => b.score - a.score);
  };

  it('accepts the official Topic upload through the romanized title', () => {
    const list = ranked(['Marunouchi Sadistic']);
    expect(list[0]!.id).toBe('4tlUwgtgdZA');
    expect(list[0]!.title).toBe(1);
    expect(decide(list.map((x) => x.score))).toEqual({ kind: 'accept', index: 0 });
  });

  it('cannot recognise the romanized video without the title alias', () => {
    const topic = ranked([]).find((x) => x.id === '4tlUwgtgdZA')!;
    expect(topic.title).toBeLessThan(0.5);
  });
});

describe('decide', () => {
  it('accepts a clear winner, asks Claude in the middle, and leaves weak results for review', () => {
    expect(decide([0.9, 0.5])).toEqual({ kind: 'accept', index: 0 });
    expect(decide([0.9, 0.88])).toEqual({ kind: 'judge' }); // too close to call
    expect(decide([0.6, 0.3])).toEqual({ kind: 'judge' });
    expect(decide([0.2])).toEqual({ kind: 'review', index: 0 });
    expect(decide([])).toEqual({ kind: 'review', index: null });
  });
});
