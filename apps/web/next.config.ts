import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // The browser tests build into their own folder, so they never clash with a running `next dev`
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  cacheComponents: true,
  experimental: {
    // Up to 3 screenshots of 1.3 MB (LIMITS.maxScreenshotBytes); Vercel caps bodies at 4.5 MB
    serverActions: { bodySizeLimit: '4mb' },
  },
  partialPrefetching: true,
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
