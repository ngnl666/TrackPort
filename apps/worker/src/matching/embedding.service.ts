import type { FeatureExtractionPipeline } from '@huggingface/transformers';

/** Turns song text into unit vectors; the semantic cache compares them by cosine distance */
export interface Embedder {
  readonly model: string;
  readonly dim: number;
  embed(texts: string[]): Promise<Float32Array[]>;
}

/** DI token; null when the semantic cache is turned off */
export const EMBEDDER = Symbol.for('trackport.embedder');

/**
 * multilingual-e5-small, 8-bit quantized: 384 dimensions, Chinese, Japanese, Korean and English
 * in one space, about 120 MB on disk and 250 MB of memory. Runs on the CPU in the worker
 * process, so a lookup costs no API call and no network round trip.
 */
export const EMBEDDING_MODEL = 'Xenova/multilingual-e5-small';
export const EMBEDDING_DIM = 384;

/**
 * The text embedded for a song. e5 models expect a "query: " prefix on both sides of a
 * symmetric comparison. Only the artist and title go in: the version is matched exactly
 * elsewhere, since "晴天" and "晴天 (live)" are close in any embedding but are different videos.
 */
export function songText(artist: string | null, title: string): string {
  return `query: ${[artist, title]
    .filter(Boolean)
    .join(' ')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()}`;
}

/**
 * Transformers.js on onnxruntime-node. The model loads once per process (a few seconds from
 * the local cache; the first run downloads it); concurrent callers share the same load.
 */
export class LocalEmbedder implements Embedder {
  readonly dim = EMBEDDING_DIM;
  private loading: Promise<FeatureExtractionPipeline> | null = null;

  constructor(
    readonly model = EMBEDDING_MODEL,
    private readonly cacheDir?: string,
  ) {}

  /**
   * Loads the model and runs one embedding, so the first job neither waits for the load nor
   * allocates the inference buffers: memory reaches its steady state at startup
   */
  async warmUp(): Promise<void> {
    await this.embed([songText(null, 'warm up')]);
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const extract = await this.pipeline();
    const output = await extract(texts, { pooling: 'mean', normalize: true });
    const [rows, dim] = output.dims as [number, number];
    const data = output.data as Float32Array;
    return Array.from({ length: rows }, (_, i) => data.slice(i * dim, (i + 1) * dim));
  }

  private pipeline(): Promise<FeatureExtractionPipeline> {
    this.loading ??= (async () => {
      const { env, pipeline } = await import('@huggingface/transformers');
      if (this.cacheDir) env.cacheDir = this.cacheDir;
      return pipeline('feature-extraction', this.model, { dtype: 'q8' });
    })().catch((err: unknown) => {
      this.loading = null; // let the next call try again
      throw err;
    });
    return this.loading;
  }
}

/** Cosine distance of two unit vectors: 0 = same direction, 2 = opposite */
export function cosineDistance(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return 1 - dot;
}
