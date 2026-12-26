#!/usr/bin/env bash
# Proves a backup can actually be restored: checks its checksum, restores it into a throw-away database, and verifies the result.
#   RESTORE_ADMIN_URL=postgres://user:pw@host/postgres  ./scripts/verify-restore.sh [dumpfile]      (default: newest dump in BACKUP_DIR)
# Checks: checksum matches; restore completes with zero errors; every table of the current schema exists; schema_migrations
# holds exactly the migrations this release ships, unmodified (checksums); every table is readable; the restored users,
# problems and submissions are counted and (when SOURCE_URL is given) compared with the live database for information.
# The scratch database is always dropped. Exit code != 0 on ANY problem. A backup that was never restored is not a backup.
set -euo pipefail
: "${RESTORE_ADMIN_URL:?RESTORE_ADMIN_URL (a role that may CREATE DATABASE, pointing at the 'postgres' database) is required}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
dump="${1:-$(ls -1t "$BACKUP_DIR"/sodak-*.dump 2>/dev/null | head -n 1 || true)}"
[ -n "$dump" ] && [ -f "$dump" ] || { echo "no dump to verify" >&2; exit 1; }

( cd "$(dirname "$dump")" && sha256sum --check --status "$(basename "$dump").sha256" ) || { echo "CHECKSUM MISMATCH: $dump is damaged" >&2; exit 1; }

pg_restore --list "$dump" > /dev/null 2>&1 || { echo "ARCHIVE UNREADABLE: $dump is truncated or corrupt" >&2; exit 1; }

scratch="sodak_verify_$(date -u +%Y%m%d%H%M%S)_$$"
# connection URL of the scratch database = admin URL with the database name replaced
scratch_url="$(printf '%s' "$RESTORE_ADMIN_URL" | sed -E "s#(postgres(ql)?://[^/]+)/[^?]*#\\1/$scratch#")"
admin() { psql "$RESTORE_ADMIN_URL" -v ON_ERROR_STOP=1 -qAt "$@"; }
scratchq() { psql "$scratch_url" -v ON_ERROR_STOP=1 -qAt "$@"; }
cleanup() { admin -c "DROP DATABASE IF EXISTS \"$scratch\" WITH (FORCE)" >/dev/null 2>&1 || true; }
trap cleanup EXIT

admin -c "CREATE DATABASE \"$scratch\""
pg_restore --no-owner --no-privileges --exit-on-error --dbname="$scratch_url" "$dump"

# 1) schema_migrations must match the migrations shipped in this release, checksum for checksum
expected="$(ls -1 "$ROOT"/db/migrations/*.sql | wc -l)"
have="$(scratchq -c "SELECT COUNT(*) FROM schema_migrations")"
[ "$have" = "$expected" ] || { echo "restored schema has $have migrations, this release ships $expected" >&2; exit 1; }
for f in "$ROOT"/db/migrations/*.sql; do
  v=$((10#$(basename "$f" | cut -c1-4)))
  want="$(tr -d '\r' < "$f" | sha256sum | cut -d' ' -f1)"
  got="$(scratchq -c "SELECT checksum FROM schema_migrations WHERE version = $v")"
  [ "$want" = "$got" ] || { echo "migration $(basename "$f") differs from the one recorded in the backup" >&2; exit 1; }
done

# 2) every table of the application exists and can be read in full
tables=0
for t in $(grep -hoiE '^CREATE TABLE +[a-z_]+' "$ROOT"/db/migrations/*.sql | awk '{print $3}'); do
  scratchq -c "SELECT COUNT(*) FROM $t" >/dev/null || { echo "table $t is missing or unreadable in the restore" >&2; exit 1; }
  tables=$((tables + 1))
done

# 3) row counts of the key tables; they can only be <= the live database (rows may have been added since the dump)
report=""
for t in users problems testcases submissions submission_testcase_results contests; do
  n="$(scratchq -c "SELECT COUNT(*) FROM $t")"
  report="$report $t=$n"
  if [ -n "${SOURCE_URL:-}" ]; then
    live="$(psql "$SOURCE_URL" -v ON_ERROR_STOP=1 -qAt -c "SELECT COUNT(*) FROM $t")"
    # rows deleted since the dump legitimately make live < restored, so this is information, not a failure
    [ "$n" -le "$live" ] || echo "note: restored $t ($n) has more rows than the live database ($live): rows were deleted after this backup" >&2
  fi
done

# 4) referential integrity survived: no orphaned queue or result rows
orph="$(scratchq -c "SELECT (SELECT COUNT(*) FROM submission_testcase_results r LEFT JOIN submissions s USING (submission_id) WHERE s.submission_id IS NULL) + (SELECT COUNT(*) FROM submissions s LEFT JOIN users u ON u.user_id = s.candidate_id WHERE u.user_id IS NULL)")"
[ "$orph" = "0" ] || { echo "restored database has $orph orphaned rows" >&2; exit 1; }

echo "restore verified: $(basename "$dump"), $tables tables readable, $have migrations match,$report"
mkdir -p "$BACKUP_DIR" && date -u +%s > "$BACKUP_DIR/.last_verified"
