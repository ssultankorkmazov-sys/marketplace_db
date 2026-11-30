import { defineConfig } from 'vitest/config';

export default defineConfig({
  // PostgreSQL integration files share market_db_test and assert whole-database
  // snapshots, so file-level parallelism can make their fixtures race.
  test: { environment: 'node', include: ['tests/**/*.test.ts'], fileParallelism: false },
});
