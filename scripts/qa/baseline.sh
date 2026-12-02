#!/usr/bin/env bash
# I0 baseline for docs/qa/WHITEBOX-PLAN.md. Run on your Mac from the repo root:
#   docker compose up -d postgres && bash scripts/qa/baseline.sh
# Writes docs/qa/baseline-<date>.md. Never reads .env.local; DATABASE_URL is forced to local Postgres.
set -uo pipefail

export DATABASE_URL="postgres://postgres:postgres@localhost:5432/club_test"
case "$DATABASE_URL" in *neon.tech*) echo "refusing: DATABASE_URL points at Neon"; exit 1;; esac

OUT="docs/qa/baseline-$(date +%F).md"
run() { # name, command...
  local name="$1"; shift
  local start=$SECONDS
  if "$@" > "/tmp/qa-$name.log" 2>&1; then r=pass; else r=FAIL; fi
  echo "| $name | $r | $((SECONDS - start)) s | /tmp/qa-$name.log |" >> "$OUT"
}

{
  echo "# Baseline $(date +%F)"
  echo
  echo "| Step | Result | Time | Log |"
  echo "|---|---|---|---|"
} > "$OUT"

run typecheck npm run typecheck
run lint npm run lint
run vitest-domain-ui npx vitest run --project domain --project ui
run vitest-worker npx vitest run --project worker
run vitest-db npx vitest run --project db
run build npm run build
run audit npm audit --audit-level=moderate
run e2e npx playwright test --reporter=line

{
  echo
  echo "## Bundle (dist/client)"
  echo '```'
  du -sh dist/client 2>/dev/null
  find dist/client -type f \( -name '*.js' -o -name '*.css' \) -exec ls -l {} + 2>/dev/null \
    | awk '{printf "%8d  %s\n", $5, $9}' | sort -rn | head -15
  echo '```'
  echo
  echo "## Outdated majors"
  echo '```'
  npm outdated 2>/dev/null | head -30
  echo '```'
} >> "$OUT"

echo "Done. Send me $OUT and the FAIL logs."
