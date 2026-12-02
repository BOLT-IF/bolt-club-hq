/** Header a test client sends to pin "now" for one request (ISO-8601 instant, UTC). */
export const TEST_NOW_HEADER = "X-Test-Now";

/**
 * Test clock override (QA harness, docs/qa/WHITEBOX-PLAN-v2.md §2). Only honoured
 * when ENV is "test". Under any other ENV the header throws, exactly like
 * X-Test-Identity, so a misconfigured deploy can never have its time faked.
 * An invalid instant also throws: a silent fallback to real time would make
 * time-travel tests pass while testing the wrong thing.
 */
export function testNowFromRequest(env: { ENV: string }, request: Request): Date | null {
  const value = request.headers.get(TEST_NOW_HEADER);
  if (value === null) return null;
  if (env.ENV !== "test") {
    throw new Error(`${TEST_NOW_HEADER} is only allowed when ENV=test (got ENV=${env.ENV})`);
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) {
    throw new Error(`${TEST_NOW_HEADER} must be an ISO-8601 instant (got "${value}")`);
  }
  return at;
}
