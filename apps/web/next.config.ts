import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // The browser tests build into their own folder, so they never clash with a running `next dev`
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  cacheComponents: true,
  experimental: {
    // Off: a reused .next/cache kept serving an old globals.css (Tailwind through the
    // Turbopack loader) after it changed, in builds (Vercel restores that cache between
    // deploys) and in `next dev` (rules appended to the file never reached the page)
    turbopackFileSystemCacheForBuild: false,
    turbopackFileSystemCacheForDev: false,
    // Up to 3 screenshots of 1.3 MB (LIMITS.maxScreenshotBytes); Vercel caps bodies at 4.5 MB
    serverActions: { bodySizeLimit: '4mb' },
  },
  partialPrefetching: true,
  // Covers go through the image optimizer: one origin instead of the Cover Art Archive's two
  // redirects (coverartarchive.org -> archive.org -> ia*.us.archive.org), resized to what the
  // card shows and cached. Covers never change, so they are kept for 30 days
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'coverartarchive.org' },
      { protocol: 'https', hostname: 'archive.org' },
      { protocol: 'https', hostname: '**.archive.org' },
      { protocol: 'https', hostname: 'i.ytimg.com' },
    ],
    minimumCacheTTL: 2_592_000,
  },
  turbopack: {
    rules: {
      '*.css': {
        loaders: ['@tailwindcss/turbopack'],
        as: '*.css',
      },
    },
  },
};

export default nextConfig;
