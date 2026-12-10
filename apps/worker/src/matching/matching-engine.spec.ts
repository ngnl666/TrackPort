import { describe, expect, it, vi } from 'vitest';
import type { MusicBrainzClient } from '../adapters/musicbrainz.adapter.js';
import type { VideoResult, YouTubeClient } from '../adapters/youtube.adapter.js';
import { QuotaExhausted } from '../errors.js';
import type { Arbiter } from '../llm/arbiter.js';
import type { CanonicalInput, MappedVideo, MappingStore } from './mapping-store.js';
import {
  MatchingEngine,
  redisSearchCache,
  type MatchContext,
  type QuotaBudget,
} from './matching-engine.js';
import { aliasKey } from './normalize.js';
import type { JudgeCache } from './semantic-cache.service.js';
import { THRESHOLDS } from './score.js';

/** The mapping table in memory: alias -> canonical, canonical -> video, mbid -> canonical */
class MemoryMappings implements MappingStore {
  aliases = new Map<string, string>();
  videos = new Map<string, MappedVideo>();
  byMbid = new Map<string, string>();
  private seq = 0;

  async findByAlias(key: string) {
    const id = this.aliases.get(key);
    return id ? { canonicalTrackId: id, video: this.videos.get(id) ?? null } : null;
  }
  async findByCanonical(id: string) {
    return this.videos.get(id) ?? null;
  }
  async upsertCanonical(input: CanonicalInput) {
    if (input.mbid && this.byMbid.has(input.mbid)) return this.byMbid.get(input.mbid)!;
    const id = `c${++this.seq}`;
    if (input.mbid) this.byMbid.set(input.mbid, id);
    return id;
  }
  async linkAlias(key: string, id: string) {
    this.aliases.set(key, id);
  }
  async save(m: MappedVideo, keys: string[]) {
    this.videos.set(m.canonicalTrackId, m);
    for (const k of keys) this.aliases.set(k, m.canonicalTrackId);
  }
  /** `${userId}|${canonicalTrackId}` -> videoId */
  votes = new Map<string, string>();
  async findUserChoice(id: string, userId: string) {
    const videoId = this.votes.get(`${userId}|${id}`);
    if (!videoId) return null;
    return {
      canonicalTrackId: id,
      videoId,
      title: videoId,
      channel: null,
      confidence: 1,
      source: 'user' as const,
    };
  }
  async vote(userId: string, id: string, videoId: string) {
    this.votes.set(`${userId}|${id}`, videoId);
    return [...this.votes].filter(([k, v]) => k.endsWith(`|${id}`) && v === videoId).length;
  }
}

const official: VideoResult = {
  videoId: 'jvr1',
  title: '周杰倫 Jay Chou【晴天】Official MV',
  channel: '周杰倫 Jay Chou',
};
const cover: VideoResult = { videoId: 'cov1', title: '晴天 cover', channel: 'Someone' };

function setup(opts: {
  results?: VideoResult[];
  quotaOk?: boolean;
  musicbrainz?: MusicBrainzClient | null;
  arbiter?: Arbiter | null;
  judgeCache?: JudgeCache | null;
}) {
  const youtube: YouTubeClient = {
    search: vi.fn().mockResolvedValue(opts.results ?? [official, cover]),
    durations: vi.fn().mockResolvedValue(new Map([['jvr1', 269_000]])),
    video: vi.fn().mockResolvedValue(null),
    playlistPage: vi.fn(),
  };
  const quota: QuotaBudget = {
    charge: vi.fn().mockResolvedValue(opts.quotaOk ?? true),
    markExhausted: vi.fn(),
  };
  const mappings = new MemoryMappings();
  const engine = new MatchingEngine({
    mappings,
    youtube,
    musicbrainz: opts.musicbrainz ?? null,
    arbiter: opts.arbiter ?? null,
    quota,
    searchCache: null,
    judgeCache: opts.judgeCache ?? null,
    warn: () => {},
  });
  const ctx: MatchContext = { mayUseClaude: async () => true, recordClaudeCall: vi.fn() };
  return { engine, youtube, quota, mappings, ctx };
}

const song = {
  artist: '周杰倫',
  artistAliases: [] as string[],
  title: '晴天',
  titleAliases: [] as string[],
  version: null,
};

describe('MatchingEngine', () => {
  it('searches once, accepts a clear winner and answers the repeat from the mapping table', async () => {
    const { engine, youtube, ctx } = setup({});

    const first = await engine.match(song, ctx);
    expect(first).toMatchObject({ status: 'matched', decidedBy: 'rule', source: 'search' });
    expect(first.candidates[first.selected!]!.videoId).toBe('jvr1');

    // Acceptance: the same song again costs no search at all
    const again = await engine.match({ ...song, title: '晴天【Official MV】' }, ctx);
    expect(again).toMatchObject({ status: 'matched', source: 'mapping', searched: false });
    expect(again.candidates[0]!.videoId).toBe('jvr1');
    expect(youtube.search).toHaveBeenCalledTimes(1);
  });

  it("keeps a playlist source's own video without searching when the rule accepts it", async () => {
    const { engine, youtube, mappings, ctx } = setup({});
    const sourceVideo = { ...official, videoId: 'src1', durationMs: 269_000 };

    const result = await engine.match({ ...song, sourceVideo }, ctx);
    expect(result).toMatchObject({
      status: 'matched',
      decidedBy: 'rule',
      source: 'playlist',
      searched: false,
    });
    expect(result.candidates.map((c) => c.videoId)).toEqual(['src1']);
    expect(youtube.search).not.toHaveBeenCalled();
    // Written back like any decided match: the next request for the song stops at the table
    expect(await mappings.findByCanonical(result.canonicalTrackId!)).toMatchObject({
      videoId: 'src1',
    });
  });

  it('keeps a lyric video from the playlist for this job only, without searching', async () => {
    const { engine, youtube, mappings, ctx } = setup({});
    const sourceVideo = {
      videoId: 'lyr1',
      title: '周杰倫 晴天 動態歌詞 Lyrics',
      channel: 'Lyrics Hub',
      durationMs: null,
    };

    const result = await engine.match({ ...song, sourceVideo }, ctx);
    expect(result.candidates[0]!.score).toBeLessThan(THRESHOLDS.autoAccept);
    expect(result).toMatchObject({ status: 'matched', source: 'playlist', searched: false });
    expect(youtube.search).not.toHaveBeenCalled();
    // Not confident enough to become everyone's answer for the song
    expect(await mappings.findByAlias(aliasKey(song.artist, song.title))).toBeNull();
  });

  it('searches when the source video is a cover, keeping it as a candidate for review', async () => {
    const { engine, youtube, ctx } = setup({ results: [official] });
    const sourceVideo = { ...cover, durationMs: null };

    const result = await engine.match({ ...song, sourceVideo }, ctx);
    expect(youtube.search).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'matched', source: 'search' });
    expect(result.candidates[result.selected!]!.videoId).toBe('jvr1');
    expect(result.candidates.map((c) => c.videoId)).toContain('cov1');
  });

  it('searches once more with "official" before leaving a song for review', async () => {
    const fanUploads: VideoResult[] = [
      { videoId: 'fan1', title: '晴天 live 2016 fancam', channel: 'someone' },
      { videoId: 'fan2', title: '晴天 KTV', channel: 'karaoke' },
    ];
    const { engine, youtube, ctx } = setup({});
    vi.mocked(youtube.search).mockImplementation(async (q: string) =>
      q.endsWith('official') ? [official] : fanUploads,
    );
    const result = await engine.match(song, ctx);

    expect(vi.mocked(youtube.search).mock.calls.map(([q]) => q)).toEqual([
      '周杰倫 晴天',
      '周杰倫 晴天 official',
    ]);
    expect(result).toMatchObject({ status: 'matched', decidedBy: 'rule' });
    expect(result.candidates[result.selected!]!.videoId).toBe('jvr1');
    // The fan uploads stay candidates for the review screen
    expect(result.candidates.map((c) => c.videoId)).toContain('fan1');
  });

  it("prefers the owner's own manual pick over the shared mapping, for them only", async () => {
    const { engine, mappings, youtube, ctx } = setup({});
    const first = await engine.match(song, ctx);
    await mappings.vote('u1', first.canonicalTrackId!, 'mine1');

    const mine = await engine.match(song, { ...ctx, userId: 'u1' });
    expect(mine).toMatchObject({ status: 'matched', source: 'mapping', decidedBy: 'user' });
    expect(mine.candidates[0]!.videoId).toBe('mine1');

    // Everyone else still gets the shared answer
    const theirs = await engine.match(song, { ...ctx, userId: 'u2' });
    expect(theirs.candidates[0]!.videoId).toBe('jvr1');
    expect(youtube.search).toHaveBeenCalledTimes(1);
  });

  it('finds the mapping for a different spelling through the MusicBrainz recording', async () => {
    const musicbrainz: MusicBrainzClient = {
      findRecording: vi.fn().mockResolvedValue({
        mbid: 'mb-sunny-day',
        title: '晴天',
        artist: '周杰倫',
        artistNames: ['周杰倫', 'Jay Chou'],
        durationMs: 269_000,
        isrc: 'TWA530300001',
        score: 100,
      }),
    };
    const { engine, youtube, ctx } = setup({ musicbrainz });
    await engine.match(song, ctx);

    // "Jay Chou" is a new alias, but MusicBrainz names the same recording
    const english = await engine.match(
      {
        artist: 'Jay Chou',
        artistAliases: [],
        title: 'Sunny Day',
        titleAliases: [],
        version: null,
      },
      ctx,
    );
    expect(english).toMatchObject({ status: 'matched', source: 'mapping' });
    expect(youtube.search).toHaveBeenCalledTimes(1);
  });

  it('carries on without MusicBrainz when it is down', async () => {
    const musicbrainz: MusicBrainzClient = {
      findRecording: vi.fn().mockRejectedValue(new Error('503')),
    };
    const { engine, ctx } = setup({ musicbrainz });
    await expect(engine.match(song, ctx)).resolves.toMatchObject({ status: 'matched' });
  });

  it('asks Claude only when the rule is unsure, and records the call', async () => {
    const vague: VideoResult[] = [
      { videoId: 'a', title: '晴天 好聽', channel: 'x' },
      { videoId: 'b', title: '晴天 歌曲', channel: 'y' },
    ];
    const arbiter: Arbiter = {
      choose: vi.fn().mockResolvedValue({
        index: 1,
        confidence: 0.9,
        call: { model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0, latencyMs: 1 },
      }),
    };
    const { engine, ctx } = setup({ results: vague, arbiter });
    const result = await engine.match(song, ctx);
    expect(arbiter.choose).toHaveBeenCalledOnce();
    expect(ctx.recordClaudeCall).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: 'matched', decidedBy: 'llm' });
  });

  it('leaves the track for review when Claude is unsure or fails, never failing the job', async () => {
    const vague: VideoResult[] = [{ videoId: 'a', title: '晴天 好聽', channel: 'x' }];
    const unsure: Arbiter = {
      choose: vi.fn().mockResolvedValue({
        index: 0,
        confidence: 0.3,
        call: { model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0, latencyMs: 1 },
      }),
    };
    const broken: Arbiter = { choose: vi.fn().mockRejectedValue(new Error('529')) };
    for (const arbiter of [unsure, broken]) {
      const { engine, mappings, ctx } = setup({ results: vague, arbiter });
      const result = await engine.match(song, ctx);
      expect(result).toMatchObject({ status: 'needs_review', selected: 0, decidedBy: null });
      expect(mappings.videos.size).toBe(0); // an undecided guess is never written back
    }
  });

  describe('semantic cache in front of Claude', () => {
    const vague: VideoResult[] = [
      { videoId: 'a', title: '晴天 好聽', channel: 'x' },
      { videoId: 'b', title: '晴天 歌曲', channel: 'y' },
    ];
    const claudeSays = (confidence: number) => ({
      choose: vi.fn().mockResolvedValue({
        index: 1,
        confidence,
        call: { model: 'm', inputTokens: 100, outputTokens: 10, costUsd: 0.001, latencyMs: 1 },
      }),
    });
    const fakeCache = (find: JudgeCache['find']): JudgeCache => ({
      find: vi.fn(find),
      save: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    });

    it('answers from the cache without calling Claude, recording a free semantic hit', async () => {
      const arbiter = claudeSays(0.9);
      const judgeCache = fakeCache(async () => ({ index: 1, confidence: 0.85, distance: 0.03 }));
      const { engine, ctx } = setup({ results: vague, arbiter, judgeCache });
      // Even with the Claude budget spent: a cached verdict costs nothing
      const result = await engine.match(song, { ...ctx, mayUseClaude: async () => false });

      expect(arbiter.choose).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'matched', decidedBy: 'llm' });
      expect(result.candidates[result.selected!]!.videoId).toBe('b');
      expect(ctx.recordClaudeCall).toHaveBeenCalledWith(
        expect.objectContaining({ costUsd: 0, inputTokens: 0, cacheLayer: 'semantic' }),
      );
    });

    it('asks Claude on a miss and keeps only confident verdicts, releasing the lock', async () => {
      for (const [confidence, saved] of [
        [0.9, true],
        [0.5, false],
      ] as const) {
        const arbiter = claudeSays(confidence);
        const judgeCache = fakeCache(async () => null);
        const { engine, ctx } = setup({ results: vague, arbiter, judgeCache });
        await engine.match(song, ctx);
        expect(arbiter.choose).toHaveBeenCalledOnce();
        expect(judgeCache.save).toHaveBeenCalledTimes(saved ? 1 : 0);
        expect(judgeCache.release).toHaveBeenCalledOnce();
      }
    });

    it('asks Claude as before when the cache itself fails', async () => {
      const arbiter = claudeSays(0.9);
      const judgeCache = fakeCache(async () => {
        throw new Error('embedding model not loaded');
      });
      const { engine, ctx } = setup({ results: vague, arbiter, judgeCache });
      const result = await engine.match(song, ctx);
      expect(arbiter.choose).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ status: 'matched', decidedBy: 'llm' });
      expect(judgeCache.save).not.toHaveBeenCalled();
    });
  });

  it('stops before searching when the daily YouTube budget is spent', async () => {
    const { engine, youtube, ctx } = setup({ quotaOk: false });
    await expect(engine.match(song, ctx)).rejects.toBeInstanceOf(QuotaExhausted);
    expect(youtube.search).not.toHaveBeenCalled();
  });

  it('searches the romanized title when the original finds nothing', async () => {
    const { engine, youtube, quota, ctx } = setup({});
    const topic: VideoResult = {
      videoId: '4tlUwgtgdZA',
      title: 'Marunouchi Sadistic',
      channel: 'Sheena Ringo - Topic',
    };
    vi.mocked(youtube.search).mockImplementation(async (q) =>
      q.includes('Marunouchi') ? [topic] : [],
    );
    const result = await engine.match(
      {
        artist: 'Sheena Ringo',
        artistAliases: ['椎名林檎'],
        title: '丸ノ内サディスティック',
        titleAliases: ['Marunouchi Sadistic'],
        version: null,
      },
      ctx,
    );
    expect(vi.mocked(youtube.search).mock.calls.map((c) => c[0])).toEqual([
      'Sheena Ringo 丸ノ内サディスティック',
      'Sheena Ringo Marunouchi Sadistic',
    ]);
    // Each search is charged to the budget on its own
    expect(vi.mocked(quota.charge).mock.calls.filter((c) => c[0].searches === 1)).toHaveLength(2);
    expect(result).toMatchObject({ status: 'matched', decidedBy: 'rule' });
    expect(result.candidates[result.selected!]!.videoId).toBe('4tlUwgtgdZA');
  });

  it('reports not found when YouTube returns nothing', async () => {
    const { engine, ctx } = setup({ results: [] });
    await expect(engine.match(song, ctx)).resolves.toMatchObject({ status: 'failed' });
  });
});

describe('redisSearchCache', () => {
  it('keeps results 7 days but an empty result only 1 day', async () => {
    const set = vi.fn().mockResolvedValue('OK');
    const cache = redisSearchCache({ get: vi.fn().mockResolvedValue(null), set });
    await cache.set('found', [official]);
    await cache.set('nothing', []);
    expect(set.mock.calls.map((c) => c[3])).toEqual([7 * 86_400, 86_400]);
  });
});
