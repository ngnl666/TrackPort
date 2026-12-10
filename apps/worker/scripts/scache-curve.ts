/**
 * Semantic cache threshold curve (week 5 acceptance): for each cosine-distance threshold, how
 * many differently written requests for a song would hit its cached answer, and how many hits
 * would return another song's answer.
 *
 *   pnpm --filter @trackport/worker build
 *   pnpm --filter @trackport/worker scache:curve [--model=Xenova/multilingual-e5-small] [--format=artist-title]
 *   pnpm --filter @trackport/worker scache:curve --chart=docs/scache-curve.svg   # the docs chart
 *
 * Data: eval/dataset.jsonl (each song with the spellings people use: 周杰倫/Jay Chou, 晴天/Sunny
 * Day) plus eval/scache-distractors.jsonl (other well-known songs by the same artists, and same
 * titles by other artists: the hard negatives a cache must not confuse).
 *
 * Setup, the worst case for false hits: the cache holds the first spelling of every song in both
 * files. Positive queries are the other spellings of the eval songs; a hit is correct when the
 * nearest cached entry within the threshold is the same song. Negative queries are the
 * distractors' spellings against a cache of the eval songs only, so any hit is false. The
 * production cache also filters by candidate video id, which this does not simulate: real
 * false hits can only be lower.
 *
 * The "guarded" columns add the cache's exact check (confirmsCachedVideo): a hit counts only if
 * the cached song's video names this request's title and carries no version it lacks, and the
 * cached request's title appears in this request's titles. The video is simulated
 * as "<artist> - <title> (Official Music Video)" from the cached song's first spelling, and the
 * request carries its song's other spellings as aliases, as the parser gives them.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cosineDistance,
  EMBEDDING_MODEL,
  LocalEmbedder,
  confirmsCachedVideo,
} from '../dist/index.js';

interface Song {
  artist: string[];
  title: string[];
}

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const arg = (name: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const model = arg('model') ?? EMBEDDING_MODEL;
const format = arg('format') ?? 'artist-title';

const read = (file: string): Song[] =>
  readFileSync(join(root, 'eval', file), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as { artist: string | string[]; title: string | string[] })
    // The eval set allows a single spelling as a plain string
    .map((s) => ({ artist: [s.artist].flat(), title: [s.title].flat() }));

const prefix = model.includes('e5') ? 'query: ' : '';
function text(artist: string, title: string): string {
  const body =
    format === 'title-artist'
      ? `${title} - ${artist}`
      : format === 'title'
        ? title
        : `${artist} ${title}`;
  return prefix + body.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

const spellings = (s: Song) =>
  s.artist.flatMap((artist) => s.title.map((title) => ({ artist, title, t: text(artist, title) })));

/** The rule check of the production cache, against a simulated official video of `cached` */
function ruleAgrees(
  query: { artist: string; title: string },
  song: Song,
  cached: Song,
  withAliases = true,
) {
  return confirmsCachedVideo(
    {
      artist: query.artist,
      artistAliases: withAliases ? song.artist.filter((a) => a !== query.artist) : [],
      title: query.title,
      titleAliases: withAliases ? song.title.filter((t) => t !== query.title) : [],
      version: null,
      durationMs: null,
    },
    {
      videoId: 'v',
      title: `${cached.artist[0]} - ${cached.title[0]} (Official Music Video)`,
      channel: cached.artist[0]!,
      durationMs: null,
      rank: 0,
    },
    // What the earlier request was titled: the cached song's first spelling
    [cached.title[0]!],
  );
}

const songs = read('dataset.jsonl');
const distractors = read('scache-distractors.jsonl');
const embedder = new LocalEmbedder(model);

async function embedAll(texts: string[]) {
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += 32)
    out.push(...(await embedder.embed(texts.slice(i, i + 32))));
  return out;
}

const started = Date.now();
// Cache: first spelling of every song; ids < songs.length are eval songs
const cacheSongs = [...songs, ...distractors];
const cacheVecs = await embedAll(cacheSongs.map((s) => spellings(s)[0]!.t));
const loadMs = Date.now() - started;

// A spelling that is also another song's spelling ("Billie Eilish bad guy" is listed for both
// bad guy and its Justin Bieber version) is ambiguous by itself: no cache can be right for it
const spellingOwners = new Map<string, Set<number>>();
cacheSongs.forEach((s, id) =>
  spellings(s).forEach(({ t }) =>
    spellingOwners.set(t, (spellingOwners.get(t) ?? new Set()).add(id)),
  ),
);
const ambiguous = (t: string) => (spellingOwners.get(t)?.size ?? 0) > 1;
const allPositives = songs.flatMap((s, id) =>
  spellings(s)
    .slice(1)
    .map((sp) => ({ ...sp, id, song: s })),
);
const positives = allPositives.filter((p) => !ambiguous(p.t));
const negatives = distractors.flatMap((s) => spellings(s).map((sp) => ({ ...sp, song: s })));
const [posVecs, negVecs] = [
  await embedAll(positives.map((p) => p.t)),
  await embedAll(negatives.map((n) => n.t)),
];

/** Nearest cached entry among the first `limit` entries */
function nearest(v: Float32Array, limit: number) {
  let best = { id: -1, dist: Infinity };
  for (let i = 0; i < limit; i++) {
    const dist = cosineDistance(v, cacheVecs[i]!);
    if (dist < best.dist) best = { id: i, dist };
  }
  return best;
}

const pos = posVecs.map((v, i) => {
  const hit = nearest(v, cacheVecs.length);
  const q = positives[i]!;
  return {
    ...hit,
    want: q.id,
    agrees: ruleAgrees(q, q.song, cacheSongs[hit.id]!),
    // Pessimistic: the parser gave no other spellings, so only the titles themselves can match
    agreesBare: ruleAgrees(q, q.song, cacheSongs[hit.id]!, false),
  };
});
const neg = negVecs.map((v, i) => {
  const hit = nearest(v, songs.length);
  const q = negatives[i]!;
  return {
    ...hit,
    agrees: ruleAgrees(q, q.song, cacheSongs[hit.id]!),
    agreesBare: ruleAgrees(q, q.song, cacheSongs[hit.id]!, false),
  };
});

const rows = [];
for (let k = 0; k <= 40; k++) {
  const t = Math.round(k * 0.005 * 1000) / 1000;
  const correct = pos.filter((p) => p.dist <= t && p.id === p.want).length;
  const wrongPos = pos.filter((p) => p.dist <= t && p.id !== p.want).length;
  const wrongNeg = neg.filter((n) => n.dist <= t).length;
  const hits = correct + wrongPos + wrongNeg;
  const gCorrect = pos.filter((p) => p.dist <= t && p.id === p.want && p.agrees).length;
  const gWrong =
    pos.filter((p) => p.dist <= t && p.id !== p.want && p.agrees).length +
    neg.filter((n) => n.dist <= t && n.agrees).length;
  const bCorrect = pos.filter((p) => p.dist <= t && p.id === p.want && p.agreesBare).length;
  const bWrong =
    pos.filter((p) => p.dist <= t && p.id !== p.want && p.agreesBare).length +
    neg.filter((n) => n.dist <= t && n.agreesBare).length;
  rows.push({
    threshold: t,
    hitRate: correct / pos.length,
    falseHits: wrongPos + wrongNeg,
    falseHitRate: hits === 0 ? 0 : (wrongPos + wrongNeg) / hits,
    guardedHitRate: gCorrect / pos.length,
    guardedFalseHits: gWrong,
    guardedFalseHitRate: gCorrect + gWrong === 0 ? 0 : gWrong / (gCorrect + gWrong),
    guardedNoAliasHitRate: bCorrect / pos.length,
    guardedNoAliasFalseHits: bWrong,
  });
}

const safe = rows.filter((r) => r.falseHits === 0).at(-1)!;
const guardedSafe = rows.filter((r) => r.guardedFalseHits === 0).at(-1)!;
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
console.log(`model ${model}, format ${format}`);
console.log(
  `${songs.length + distractors.length} cached songs, ${pos.length} positive (${allPositives.length - positives.length} ambiguous left out) and ${neg.length} negative queries; embedding took ${loadMs} ms incl. load`,
);
console.log(
  'threshold  hit rate  false hits  false-hit rate | guarded: hit rate  false hits | no aliases: hit rate  false hits',
);
for (const r of rows.filter((_, i) => i % 2 === 0)) {
  console.log(
    `${r.threshold.toFixed(3).padStart(9)}  ${pct(r.hitRate).padStart(8)}  ${String(r.falseHits).padStart(10)}  ${pct(r.falseHitRate).padStart(14)} | ${pct(r.guardedHitRate).padStart(17)}  ${String(r.guardedFalseHits).padStart(10)} | ${pct(r.guardedNoAliasHitRate).padStart(20)}  ${String(r.guardedNoAliasFalseHits).padStart(10)}`,
  );
}
console.log(
  `highest threshold with no false hit: ${safe.threshold} (hit rate ${pct(safe.hitRate)})`,
);
console.log(
  `with the rule check: ${guardedSafe.threshold} (hit rate ${pct(guardedSafe.guardedHitRate)})`,
);

// The closest wrong pairs say what the cache would confuse first
const closeWrong = [
  ...pos
    .filter((p) => p.id !== p.want)
    .map((p, i) => ({ dist: p.dist, q: positives[pos.indexOf(p)]!.t, hit: cacheSongs[p.id]!, i })),
  ...neg.map((n, i) => ({ dist: n.dist, q: negatives[i]!.t, hit: cacheSongs[n.id]!, i })),
]
  .sort((a, b) => a.dist - b.dist)
  .slice(0, 8);
console.log('false hits that pass the exact check (any threshold up to 0.1):');
[
  ...pos.map((p, i) => ({ ...p, q: positives[i]!.t, wrong: p.id !== p.want })),
  ...neg.map((n, i) => ({ ...n, q: negatives[i]!.t, wrong: true })),
]
  .filter((x) => x.wrong && x.agrees && x.dist <= 0.1)
  .forEach((x) =>
    console.log(`  ${x.dist.toFixed(4)}  ${x.q}  ->  ${spellings(cacheSongs[x.id]!)[0]!.t}`),
  );
console.log('closest wrong matches:');
for (const w of closeWrong) {
  console.log(`  ${w.dist.toFixed(4)}  ${w.q}  ->  ${w.hit.artist[0]} ${w.hit.title[0]}`);
}

// What the cache catches at a given threshold: the correct hits, with their distance
const showAt = Number(arg('show') ?? NaN);
if (!Number.isNaN(showAt)) {
  console.log(`correct hits at ${showAt}:`);
  pos
    .map((p, i) => ({ ...p, q: positives[i]!.t }))
    .filter((p) => p.dist <= showAt && p.id === p.want)
    .sort((a, b) => a.dist - b.dist)
    .forEach((p) =>
      console.log(`  ${p.dist.toFixed(4)}  ${p.q}  ->  ${spellings(cacheSongs[p.id]!)[0]!.t}`),
    );
}

const slug = `${model.split('/').at(-1)}-${format}`;

/**
 * The curve as an SVG for the docs: one percent axis, four series. Colors are the dataviz
 * reference palette (slots 1-4), validated for both themes; every line is also labelled at its
 * end, since three light-mode colors are below 3:1 contrast. Only for the production setup.
 */
function curveSvg(chosen: number): string {
  const W = 760;
  const H = 458;
  const m = { top: 92, right: 200, bottom: 52, left: 56 };
  const pw = W - m.left - m.right;
  const ph = H - m.top - m.bottom;
  const xMax = 0.2;
  const x = (t: number) => m.left + (t / xMax) * pw;
  const y = (v: number) => m.top + (1 - v) * ph;
  const series = [
    { key: 'hitRate', label: '命中率（只看向量）', dash: '' },
    { key: 'falseHitRate', label: '誤命中率（只看向量）', dash: '6 4' },
    { key: 'guardedNoAliasHitRate', label: '命中率（精確檢查、無別名）', dash: '' },
    { key: 'guardedFalseHitRate', label: '誤命中率（精確檢查）', dash: '6 4' },
  ] as const;
  const path = (key: (typeof series)[number]['key']) =>
    rows
      .map((r, i) => `${i ? 'L' : 'M'}${x(r.threshold).toFixed(1)},${y(r[key]).toFixed(1)}`)
      .join('');
  // Direct labels at the line ends, nudged apart so none overlap
  const ends = series.map((s, i) => ({ i, y: y(rows.at(-1)![s.key]) })).sort((a, b) => a.y - b.y);
  for (let k = 1; k < ends.length; k++) ends[k]!.y = Math.max(ends[k]!.y, ends[k - 1]!.y + 18);
  const labelY = new Map(ends.map((e) => [e.i, e.y]));
  const xs = Array.from({ length: 6 }, (_, i) => i * 0.04);
  const ys = [0, 0.25, 0.5, 0.75, 1];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="t d">
<title id="t">Semantic cache：門檻 vs. 命中率／誤命中率</title>
<desc id="d">${model}，${pos.length} 個不同寫法的請求、${neg.length} 個難分辨的負例。只看向量時，0.04 以上開始出現誤命中；加上精確檢查後，誤命中在 ${guardedSafe.threshold} 以內都是 0。採用門檻 ${chosen}。</desc>
<style>
  text { font-family: -apple-system, 'Segoe UI', 'PingFang TC', 'Noto Sans TC', sans-serif; }
  .bg { fill: #ffffff; } .grid { stroke: #e5e5e5; stroke-width: 1; }
  .axis, .sub { fill: #666666; font-size: 12px; } .title { fill: #191919; font-size: 16px; font-weight: 600; }
  .label { fill: #191919; font-size: 12px; }
  .line { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
  .mark { stroke: #666666; stroke-width: 1; stroke-dasharray: 3 3; }
  .s1 { stroke: #257de0; } .s2 { stroke: #f47230; } .s3 { stroke: #00b894; } .s4 { stroke: #f2a600; }
  @media (prefers-color-scheme: dark) {
    .bg { fill: #191919; } .grid { stroke: #333333; }
    .axis, .sub { fill: #9c9c9c; } .title, .label { fill: #efefef; } .mark { stroke: #9c9c9c; }
    .s1 { stroke: #338ced; } .s2 { stroke: #e76624; } .s3 { stroke: #00a888; } .s4 { stroke: #d28e05; }
  }
</style>
<rect class="bg" width="${W}" height="${H}" rx="8"/>
<text class="title" x="${m.left}" y="28">Semantic cache：門檻 vs. 命中率／誤命中率</text>
<text class="sub" x="${m.left}" y="48">${model.split('/').at(-1)} · ${pos.length} 個不同寫法的請求、${neg.length} 個難分辨的負例（同歌手的其他歌、同名不同歌手）</text>
<text class="sub" x="${m.left}" y="66">精確檢查且解析有給別名時，命中率和藍線完全相同（檢查沒有擋掉任何正確命中）；綠線是完全沒有別名的最差情況。</text>
${ys.map((v) => `<line class="grid" x1="${m.left}" x2="${m.left + pw}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${m.left - 8}" y="${y(v) + 4}" text-anchor="end">${v * 100}%</text>`).join('\n')}
${xs.map((t) => `<text class="axis" x="${x(t)}" y="${m.top + ph + 20}" text-anchor="middle">${t.toFixed(2)}</text>`).join('\n')}
<text class="axis" x="${m.left + pw / 2}" y="${H - 12}" text-anchor="middle">cosine 距離門檻</text>
<line class="mark" x1="${x(chosen)}" x2="${x(chosen)}" y1="${m.top}" y2="${m.top + ph}"/>
<text class="axis" x="${x(chosen) + 6}" y="${m.top + 12}">採用 ${chosen}</text>
${series.map((s, i) => `<path class="line s${i + 1}" d="${path(s.key)}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ''}/>`).join('\n')}
${series.map((s, i) => `<line x1="${x(xMax) + 8}" x2="${x(xMax) + 22}" y1="${labelY.get(i)! - 4}" y2="${labelY.get(i)! - 4}" class="s${i + 1}" stroke-width="2"${s.dash ? ` stroke-dasharray="4 3"` : ''}/><text class="label" x="${x(xMax) + 28}" y="${labelY.get(i)}">${s.label}</text>`).join('\n')}
</svg>
`;
}

const chartArg = arg('chart');
if (chartArg) {
  const chartPath = join(root, chartArg);
  writeFileSync(chartPath, curveSvg(Number(arg('chosen') ?? 0.08)));
  console.log(`Saved ${chartPath}`);
}
const out = join(root, 'eval/results', `scache-curve-${slug}.json`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(
  out,
  `${JSON.stringify({ model, format, positives: pos.length, negatives: neg.length, safe, guardedSafe, rows }, null, 2)}\n`,
);
console.log(`Saved ${out}`);
