import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The DB-backed suites (app/lib/keypair.db.test.ts, app/lib/moderation.db.test.ts) each TRUNCATE
    // the single shared `ia_items_test` Postgres between tests — and a `TRUNCATE auth."user" CASCADE`
    // in one file cascades into the `items.*` tables another file is seeding. Vitest runs test FILES
    // in parallel by default, so two DB files clobber each other's fixtures mid-test. Run test files
    // serially (mirrors apps/api/vitest.config.ts) so the full run stays green when
    // ITEMS_TEST_DATABASE_URL is set; the suite is small and fast. The non-DB files are unaffected.
    fileParallelism: false,
  },
});
