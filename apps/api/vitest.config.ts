import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The DB-backed suites (src/repo/prisma.db.test.ts, src/db.test.ts) each TRUNCATE the
    // single shared `ia_items_test` Postgres between tests. Vitest runs test FILES in parallel
    // by default, so two DB files would clobber each other's fixtures (cross-file TRUNCATE
    // contention). Run test files serially — the suites are small and fast, and this keeps the
    // full run green when ITEMS_TEST_DATABASE_URL is set. (Alternative, if speed ever matters:
    // give each DB test file its own `_test` database.)
    fileParallelism: false,
  },
});
