#!/usr/bin/env bash
# Runs inside the `db-backup` container: back up, verify the restore, sleep, repeat. A failure never stops the loop (the next
# attempt may succeed) but is recorded in $BACKUP_DIR/.last_failure and makes the container's healthcheck fail, which is what alerts should watch.
set -uo pipefail
INTERVAL="${BACKUP_INTERVAL_SECONDS:-21600}"
BACKUP_DIR="${BACKUP_DIR:-/backups}"; export BACKUP_DIR
cd "$(dirname "$0")/.."
while true; do
  if ./scripts/backup-db.sh && SOURCE_URL="$DATABASE_URL" ./scripts/verify-restore.sh; then rm -f "$BACKUP_DIR/.last_failure"
  else date -u +%FT%TZ > "$BACKUP_DIR/.last_failure"; echo "BACKUP OR RESTORE VERIFICATION FAILED" >&2; fi
  sleep "$INTERVAL"
done
