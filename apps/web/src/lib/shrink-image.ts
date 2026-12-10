import { LIMITS } from '@trackport/contracts';

/** Claude's largest useful size for Sonnet 5.5; anything bigger is scaled down on its side */
const MAX_EDGE = 2576;
const QUALITIES = [0.9, 0.8, 0.7, 0.6, 0.5];

/**
 * Re-encodes a screenshot as JPEG with its long edge at most 2576 px, lowering the quality until
 * it fits LIMITS.maxScreenshotBytes. Runs in the browser, so only the small file is uploaded.
 */
export async function shrinkImage(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas unavailable');
  // JPEG has no transparency: paint white first so dark-mode PNGs keep their contrast
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  for (const quality of QUALITIES) {
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', quality),
    );
    if (blob && blob.size <= LIMITS.maxScreenshotBytes) return blob;
  }
  throw new Error('image too large');
}
