#!/usr/bin/env bash
# Error watch: grep syspro-erp-app logs for unhandled errors and alert on
# threshold breaches. Runs from the host crontab alongside health-check.sh.
# State in /var/lib/syspro-health; alerts via send-alert.py (SMTP creds in .env).
set -uo pipefail

STATE_DIR=/var/lib/syspro-health
STATE_FILE="$STATE_DIR/error-watch.state"
LOG=/var/log/syspro-error-watch.log
CONTAINER=syspro-erp-app
WINDOW_MIN=10
THRESHOLD=${ERROR_THRESHOLD:-5}
PATTERN='\[error\]|Unhandled|unhandledRejection|FATAL|panic:|Error occurred prerendering|ECONNREFUSED.*postgres|terminating connection'

mkdir -p "$STATE_DIR"
SINCE=$(docker inspect -f '{{.State.StartedAt}}' "$CONTAINER" 2>/dev/null || true)
COUNT=$(docker logs --since "${WINDOW_MIN}m" "$CONTAINER" 2>&1 \
  | grep -cE "$PATTERN" || true)
COUNT=${COUNT:-0}
echo "$(date -Is) errors(last ${WINDOW_MIN}m)=${COUNT} threshold=${THRESHOLD} started=${SINCE}" >> "$LOG"

LAST=$(cat "$STATE_FILE" 2>/dev/null || echo 0)
if [ "$COUNT" -ge "$THRESHOLD" ] && [ "$LAST" -lt "$THRESHOLD" ]; then
  SAMPLE=$(docker logs --since "${WINDOW_MIN}m" "$CONTAINER" 2>&1 | grep -E "$PATTERN" | tail -5)
  printf 'syspro-erp-app error spike: %s errors in %s min\n\n%s\n' "$COUNT" "$WINDOW_MIN" "$SAMPLE" \
    | python3 /opt/syspro-erp/cron/send-alert.py "ALERT: app error spike ($COUNT/${WINDOW_MIN}m)" 2>/dev/null || true
fi
echo "$COUNT" > "$STATE_FILE"
