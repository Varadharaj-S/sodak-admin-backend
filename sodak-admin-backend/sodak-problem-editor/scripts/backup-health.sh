#!/bin/sh
# Healthy = the last restore verification succeeded within 2 backup intervals, and the most recent attempt did not fail.
BACKUP_DIR="${BACKUP_DIR:-/backups}"; MAX=$(( ${BACKUP_INTERVAL_SECONDS:-21600} * 2 + 900 ))
[ ! -f "$BACKUP_DIR/.last_failure" ] || exit 1
[ -f "$BACKUP_DIR/.last_verified" ] || exit 1
[ $(( $(date -u +%s) - $(cat "$BACKUP_DIR/.last_verified") )) -le "$MAX" ]
