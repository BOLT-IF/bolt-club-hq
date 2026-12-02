import { defineConfig } from "vitest/config";

/**
 * QA probe suites (docs/qa/WHITEBOX-PLAN-v2.md, I1+). NOT part of `npm test` /
 * CI: probes may intentionally fail while proving a suspected bug, so they run
 * only on demand against local Postgres:
 *
 *   DATABASE_URL=postgres://postgres:postgres@localhost:5432/club_test \
 *     npx vitest run --config tests/qa/vitest.config.ts [file-filter]
 *
 * The seed loader (tests/qa/seed.db.test.ts) is also matched here; without
 * QA_SEED=1 it skips. Type checking still comes from tsconfig.worker.json
 * (tests/qa is in its include), so CI keeps every probe compiling.
 */
export default defineConfig({
  test: {
    include: ["tests/qa/**/*.db.test.ts"],
    environment: "node",
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
