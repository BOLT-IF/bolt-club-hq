#!/usr/bin/env bash
# I0 harness (docs/qa/WHITEBOX-PLAN-v2.md §2): reset the local app DB, apply all
# migrations, then load the QA seed dataset. Run from the repo root:
#   bash scripts/qa/reset-and-seed.sh
#
# Never reads .env.local; DATABASE_URL is forced to local Postgres unless the
# caller exports QA_SEED_ALLOW_NEON=1 with an explicit throwaway QA branch URL.
set -euo pipefail

export PATH="$HOME/.rd/bin:$PATH"   # Rancher Desktop's docker (docs/ops/local-dev.md)
export DATABASE_URL="${DATABASE_URL:-postgres://postgres:postgres@localhost:5432/club_test}"
case "$DATABASE_URL" in
  *neon.tech*) if [ "${QA_SEED_ALLOW_NEON:-}" != "1" ]; then
    echo "refusing: DATABASE_URL points at Neon. Set QA_SEED_ALLOW_NEON=1 only for a throwaway QA branch." >&2
    exit 1
  fi ;;
esac

# Fresh schema: drop and recreate the database the local app uses.
# -p bolt-club-hq pins the compose project so a worktree checkout reuses the
# running container instead of trying to start a second one on port 5432.
if [ "${QA_SEED_ALLOW_NEON:-}" != "1" ]; then
  docker compose -p bolt-club-hq up -d postgres >/dev/null
  psql_docker() { docker compose -p bolt-club-hq exec -T postgres psql -U postgres "$@"; }
  psql_docker -c 'drop database if exists club_test with (force)' >/dev/null
  psql_docker -c 'create database club_test' >/dev/null
fi

npx drizzle-kit migrate
QA_SEED=1 npx vitest run --project db tests/qa/seed.db.test.ts
