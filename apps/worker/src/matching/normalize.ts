/**
 * Text normalization shared by the mapping-table key and the scoring function.
 * Goal: two spellings of the same song that only differ in width, case, punctuation or
 * decoration ("【Official MV】", "(Lyrics)") normalize to the same string.
 */

/** Bracketed decorations that never belong to a song title */
const DECORATION =
  /[([【「『〔（][^)\]】」』〕）]*(official|mv|m\/v|music video|lyrics?|lyric video|audio|hd|4k|visualizer|動態歌詞|歌詞|官方|完整版|高音質)[^)\]】」』〕）]*[)\]】」』〕）]/giu;

/** Lowercase, NFKC (full-width -> half-width), no decorations, punctuation or spaces */
export function normalizeText(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(DECORATION, ' ')
    .replace(/\b(feat|ft)\.?\s.*$/u, ' ') // "Song feat. X" -> "Song"; featured artists vary a lot
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** Mapping-table key: normalized artist and title. Spec: map:{platform}:{artist}:{title} */
export function aliasKey(artist: string | null, title: string): string {
  return `${normalizeText(artist)}|${normalizeText(title)}`;
}

/** Character bigrams; work for CJK titles (no word breaks) and Latin titles alike */
function bigrams(s: string): Map<string, number> {
  const out = new Map<string, number>();
  if (s.length === 1) out.set(s, 1);
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

/**
 * How much of `needle` appears in `haystack`, 0..1. Exact containment is 1; otherwise the share
 * of the needle's bigrams found in the haystack. Asymmetric on purpose: a video title carries
 * extra words ("周杰倫 Jay Chou【晴天 Sunny Day】Official MV") that should not lower the score.
 */
export function containment(needle: string, haystack: string): number {
  const a = normalizeText(needle);
  const b = normalizeText(haystack);
  if (!a || !b) return 0;
  if (b.includes(a)) return 1;
  const ga = bigrams(a);
  const gb = bigrams(b);
  let hit = 0;
  let total = 0;
  for (const [g, n] of ga) {
    total += n;
    hit += Math.min(n, gb.get(g) ?? 0);
  }
  return total === 0 ? 0 : hit / total;
}
