/**
 * Downloads the embedding model into a directory, for the Docker build:
 *   node node_modules/@trackport/worker/dist/download-model.js /app/models
 * The image then serves it from disk (MODEL_CACHE_DIR), so production never fetches it.
 */
import { LocalEmbedder } from './matching/embedding.service.js';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: download-model.js <directory>');
  process.exit(1);
}
const embedder = new LocalEmbedder(undefined, dir);
await embedder.warmUp();
const [vector] = await embedder.embed(['query: 周杰倫 晴天']);
console.log(`${embedder.model} saved to ${dir} (${vector!.length} dimensions)`);
