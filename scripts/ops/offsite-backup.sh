#!/usr/bin/env bash
# Off-site DB backup copy — syncs /root/db-backups to remote object storage.
# Complements backup-db.sh (which keeps 14 days of dumps on this VPS — same
# disk as the DB, so not a real disaster path on its own).
#
# SETUP (one-time):
#   apt install rclone
#   rclone config        # create a remote named 'offsite' (S3/B2/GDrive/sftp)
#   crontab -e           # add: 30 3 * * * /opt/syspro-erp/cron/offsite-backup.sh
# Or set OFFSITE_REMOTE env to any rclone remote:path.
#
# The script is idempotent — rclone sync only transfers changed objects.
set -euo pipefail

BACKUP_DIR=${BACKUP_DIR:-/root/db-backups}
REMOTE=${OFFSITE_REMOTE:-offsite:syspro-erp/db-backups}
LOG=/var/log/syspro-offsite-backup.log

if ! command -v rclone >/dev/null 2>&1; then
  echo "$(date -Is) rclone not installed — offsite backup skipped" >> "$LOG"
  exit 0
fi

echo "$(date -Is) syncing $BACKUP_DIR -> $REMOTE" >> "$LOG"
rclone sync "$BACKUP_DIR" "$REMOTE" --log-level INFO --log-file "$LOG" \
  && echo "$(date -Is) sync complete" >> "$LOG" \
  || { echo "$(date -Is) SYNC FAILED" >> "$LOG"; exit 1; }
