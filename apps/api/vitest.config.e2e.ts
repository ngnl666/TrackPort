import { defineConfig } from 'vitest/config';

// Needs Postgres and Redis: run `pnpm infra:up` locally; CI uses service containers
export default defineConfig({
  test: {
    globals: true,
    root: './',
    include: ['test/**/*.e2e-spec.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
