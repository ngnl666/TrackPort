import { defineConfig } from 'vitest/config';

// 需要 Postgres 與 Redis：本機先 `pnpm infra:up`，CI 用 services 容器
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
