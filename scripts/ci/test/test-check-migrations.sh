#!/usr/bin/env bash
# Tests for scripts/ci/check-migrations.sh (S0.5 "Tests first").
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
CI="$HERE/.."
FIX="$HERE/fixtures/migrations"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

echo "check-migrations.sh"

expect_status "linear migration chain passes" 0 -- \
  bash "$CI/check-migrations.sh" "$FIX/ok"

# Two migrations that both descend from 0000 create two heads, which fails.
expect_status "two migration heads fail" 1 -- \
  bash "$CI/check-migrations.sh" "$FIX/two-heads"
expect_contains "failure reports both heads" "0001_branch_a"

# The real repo migrations chain must pass.
REPO_MIG="$CI/../../db/migrations"
expect_status "real migrations folder passes" 0 -- \
  bash "$CI/check-migrations.sh" "$REPO_MIG"

# An unjournaled .sql file must be rejected so Vitest and drizzle-kit never diverge.
WORK="$(mktemp -d "${TMPDIR:-/tmp}/check-mig.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
cp -R "$FIX/ok/." "$WORK/orphan"
echo "SELECT 1;" > "$WORK/orphan/0002_orphan.sql"
expect_status "unjournaled sql file fails" 1 -- \
  bash "$CI/check-migrations.sh" "$WORK/orphan"
expect_contains "failure names unjournaled sql file" "0002_orphan.sql"

# When snapshots exist in meta/, a missing snapshot for the latest idx must fail.
cp -R "$FIX/ok/." "$WORK/missing-snap"
echo '{}' > "$WORK/missing-snap/meta/0000_snapshot.json"
expect_status "missing latest snapshot fails" 1 -- \
  bash "$CI/check-migrations.sh" "$WORK/missing-snap"
expect_contains "failure reports missing snapshot" "0001_snapshot.json"

finish
