#!/usr/bin/env bash
# Takes a consistent logical backup of the application database.
#   DATABASE_URL=postgres://... BACKUP_DIR=/backups ./scripts/backup-db.sh
# Output: $BACKUP_DIR/sodak-<UTC timestamp>.dump (pg_dump custom format, compressed) + .sha256
# Safety: written to a temporary name and renamed only when complete, then its table of contents is read back and its
# checksum recorded, so a half-written or truncated dump never looks like a good backup. Old dumps are pruned by age,
# but the newest BACKUP_KEEP_MIN dumps are always kept (a long outage of this job must not delete the last good copy).
# NOTE: this is a logical snapshot. Recovery point = time of the last dump. It is NOT point-in-time recovery (WAL archiving).
set -euo pipefail
: "${DATABASE_URL:?DATABASE_URL is required}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
KEEP_MIN="${BACKUP_KEEP_MIN:-3}"
mkdir -p "$BACKUP_DIR"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$BACKUP_DIR/sodak-$stamp.dump"
trap 'rm -f "$file.partial"' EXIT

pg_dump --format=custom --compress=6 --no-owner --no-privileges --lock-wait-timeout=30000 --file="$file.partial" "$DATABASE_URL"
[ -s "$file.partial" ] || { echo "backup is empty" >&2; exit 1; }
pg_restore --list "$file.partial" > /dev/null          # unreadable archive = failed backup
mv "$file.partial" "$file"
( cd "$BACKUP_DIR" && sha256sum "$(basename "$file")" > "$(basename "$file").sha256" )
trap - EXIT
echo "backup ok: $file ($(wc -c < "$file") bytes)"

# retention: delete dumps older than RETENTION_DAYS, but never go below KEEP_MIN dumps
count=$(ls -1 "$BACKUP_DIR"/sodak-*.dump 2>/dev/null | wc -l)
if [ "$count" -gt "$KEEP_MIN" ]; then
  ls -1t "$BACKUP_DIR"/sodak-*.dump | tail -n +"$((KEEP_MIN + 1))" | while read -r old; do
    if [ -n "$(find "$old" -mtime +"$RETENTION_DAYS" -print 2>/dev/null)" ]; then rm -f "$old" "$old.sha256"; echo "pruned $old"; fi
  done
fi
# optional hook for shipping the dump off this machine (object storage, another host): BACKUP_POST_HOOK='rclone copy "$BACKUP_FILE" remote:sodak/'
if [ -n "${BACKUP_POST_HOOK:-}" ]; then BACKUP_FILE="$file" sh -c "$BACKUP_POST_HOOK"; fi
