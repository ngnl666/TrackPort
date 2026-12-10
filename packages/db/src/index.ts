export * from './client.js';
export * from './schema.js';
export { runMigrations } from './migrate.js';
// Re-exported so other packages build queries with this package's drizzle-orm instance;
// a second copy (pnpm resolves one per peer set) has incompatible types
export {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm';
/** Self-joins (a table twice in one query) */
export { alias } from 'drizzle-orm/pg-core';
