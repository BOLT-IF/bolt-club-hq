#!/usr/bin/env bash
# Monthly restore drill (PLAN §13 "Scheduled", §15 "Money disputes"). Runs in restore-drill.yml.
#
# Usage: restore-drill.sh <dump-dir>
#
# Restores the LATEST encrypted dump into a throwaway database and runs a smoke query.
# A backup that has never been restored is not a backup, so this job fails loudly.
#
# Requires:
#   BACKUP_ENCRYPTION_KEY   same key that backup-db.sh used
#   RESTORE_TARGET_URL      a throwaway database with a different name from the live database.
#   DATABASE_URL            the live database, used for a read-only identity check.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "usage: restore-drill.sh <dump-dir>" >&2
  exit 2
fi
DIR="$1"

if [ -z "${BACKUP_ENCRYPTION_KEY:-}" ]; then
  echo "restore-drill: BACKUP_ENCRYPTION_KEY is not set." >&2
  exit 1
fi
if [ -z "${RESTORE_TARGET_URL:-}" ]; then
  echo "restore-drill: RESTORE_TARGET_URL is not set (point it at a throwaway database)." >&2
  exit 1
fi
if [ -z "${DATABASE_URL:-}" ]; then
  echo "restore-drill: DATABASE_URL is required to verify the restore target." >&2
  exit 1
fi

# Ask PostgreSQL which database each connection actually selects. This covers URI aliases,
# driver defaults and connection parameters. A distinct database name is required even if
# the URLs appear to point to different servers.
database_name() {
  psql -X "$1" -v ON_ERROR_STOP=1 -tA -c 'SELECT current_database()' </dev/null
}
LIVE_DB="$(database_name "$DATABASE_URL")"
TARGET_DB="$(database_name "$RESTORE_TARGET_URL")"
if [ -z "$LIVE_DB" ] || [ -z "$TARGET_DB" ] || [ "$LIVE_DB" = "$TARGET_DB" ]; then
  echo "restore-drill: the restore target must be a throwaway database with a distinct name." >&2
  exit 1
fi

# File names carry a UTC timestamp (YYYYMMDDTHHMMSSZ), so a lexical sort is chronological.
LATEST="$(find "$DIR" -maxdepth 1 -name 'bolt-club-hq-*.sql.enc' -print 2>/dev/null | sort | tail -n 1)"
if [ -z "$LATEST" ]; then
  echo "restore-drill: no encrypted dump found in $DIR." >&2
  exit 1
fi
echo "restore-drill: restoring latest dump $(basename "$LATEST")"

# Reset and restore in one transaction. If decryption fails, the stream ends before COMMIT
# and psql disconnects with the schema changes still uncommitted.
{
  printf '%s\n' 'BEGIN;' \
    'DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;'
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_ENCRYPTION_KEY -in "$LATEST" \
    && printf '\n%s\n' 'COMMIT;'
} | psql -X "$RESTORE_TARGET_URL" -v ON_ERROR_STOP=1 -q

# Smoke query: the restored database must answer, and report a table count.
COUNT="$(psql -X "$RESTORE_TARGET_URL" -v ON_ERROR_STOP=1 -tA -c "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'" </dev/null)"
case "$COUNT" in
  ''|*[!0-9]*)
    echo "restore-drill: smoke query returned no count (got '$COUNT')." >&2
    exit 1
    ;;
esac

echo "restore-drill: OK. Restored $(basename "$LATEST"); public tables=$COUNT."
