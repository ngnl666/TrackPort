'use client';

import { optimized, smallCover } from '@/components/cover';
import { useEffect, useState } from 'react';

/**
 * A cover's main colours, for the ambient gradient behind the header. Read from a 12x12 copy
 * of the image, served from our own origin by the image optimizer. Painting a
 * gradient is far cheaper than blurring a full-width copy of the cover, which cost about a
 * second of main thread on a throttled phone.
 */

type Rgb = [number, number, number];
const cache = new Map<string, Promise<Rgb[] | null>>();

function read(src: string): Promise<Rgb[] | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      try {
        const size = 12;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);
        const pixels: Rgb[] = [];
        for (let i = 0; i < data.length; i += 4)
          pixels.push([data[i]!, data[i + 1]!, data[i + 2]!]);
        // Same origin (the image optimizer), so the canvas is readable
        // Most colourful first, skipping near-black and near-white (letterbox bars, paper)
        const vivid = pixels
          .map((p) => ({ p, sat: Math.max(...p) - Math.min(...p), lum: (p[0] + p[1] + p[2]) / 3 }))
          .filter((x) => x.lum > 28 && x.lum < 235)
          .sort((a, b) => b.sat - a.sat);
        const picks = [vivid[0]?.p, vivid[Math.floor(vivid.length / 3)]?.p].filter(
          (p): p is Rgb => !!p,
        );
        resolve(picks.length > 0 ? picks : null);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function colorsOf(src: string) {
  let found = cache.get(src);
  if (!found) {
    found = read(src);
    cache.set(src, found);
  }
  return found;
}

/** The first source that loads: album art, then the video thumbnail */
export function useCoverColors(coverUrl: string | null, videoId: string | null | undefined) {
  const [colors, setColors] = useState<Rgb[] | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      // The small images the collage and thumbnails already loaded (same cache entry)
      for (const src of [
        coverUrl && optimized(smallCover(coverUrl), 256),
        videoId && optimized(`https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`, 256),
      ]) {
        if (!src) continue;
        const found = await colorsOf(src);
        if (found) {
          if (live) setColors(found);
          return;
        }
      }
      if (live) setColors(null);
    })();
    return () => {
      live = false;
    };
  }, [coverUrl, videoId]);
  return colors;
}

/** Two soft radial glows from the colours, fading into the page */
export function ambientGradient(colors: Rgb[]) {
  const [a, b = a] = colors.map(([r, g, bl]) => `rgb(${r} ${g} ${bl})`);
  return `radial-gradient(70% 90% at 15% 0%, ${a} 0%, transparent 70%), radial-gradient(60% 80% at 85% 10%, ${b} 0%, transparent 65%)`;
}
