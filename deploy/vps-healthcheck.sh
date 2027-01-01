#!/usr/bin/env bash
#
# Sibidi by Coris Labs: health probe for cron. Restarts the containers after 3 consecutive failures.
#
#   echo '* * * * * root bash /opt/sibidi/deploy/vps-healthcheck.sh' | sudo tee /etc/cron.d/sibidi-healthcheck
#
# Log: /var/log/sibidi-healthcheck.log (one line per run, rotated at 1 MB, one old file kept).
# Before stopping Sibidi on purpose, remove the cron file, or this script will start it again.
# Exit code: 0 when healthy, 1 otherwise.

set -uo pipefail

readonly APP_DIR=/opt/sibidi
readonly BASE_URL=http://127.0.0.1:8787
readonly STATE_DIR=/var/lib/sibidi
readonly FAILURES_FILE=$STATE_DIR/healthcheck.failures
readonly LOG_FILE=/var/log/sibidi-healthcheck.log
readonly MAX_FAILURES=3
readonly MAX_LOG_BYTES=1048576

log() {
  local line
  line="$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"
  printf '%s\n' "$line" >>"$LOG_FILE"
  if [[ -t 1 ]]; then printf '%s\n' "$line"; fi
}

# Prints a short summary and returns 0 when both endpoints answer correctly, otherwise prints the reason.
probe() {
  local health metrics
  if ! health=$(curl -fsS --max-time 5 "$BASE_URL/health" 2>&1); then
    echo "/health: $health"
    return 1
  fi
  if [[ $health != *'"status":"ok"'* ]]; then
    echo "/health: unexpected answer"
    return 1
  fi
  if ! metrics=$(curl -fsS --max-time 5 "$BASE_URL/metrics" 2>&1); then
    echo "/metrics: $metrics"
    return 1
  fi
  if [[ $metrics != *'"service":"sibidi"'* ]]; then
    echo "/metrics: unexpected answer"
    return 1
  fi
  grep -oE '"(uptimeSeconds|activeKeys|keysVerified|connectedWorkspaces)":[0-9]+' <<<"$metrics" | tr -d '"' | tr '\n' ' '
}

mkdir -p "$STATE_DIR"

# A restart can take longer than the cron interval: never run twice at once.
exec 9>"$STATE_DIR/healthcheck.lock"
flock -n 9 || exit 0

if [[ -f $LOG_FILE && $(stat -c %s "$LOG_FILE") -gt $MAX_LOG_BYTES ]]; then mv -f "$LOG_FILE" "$LOG_FILE.1"; fi

failures=$(cat "$FAILURES_FILE" 2>/dev/null)
[[ $failures =~ ^[0-9]+$ ]] || failures=0

if result=$(probe); then
  if ((failures > 0)); then log "RECOVERED after $failures failure(s)"; fi
  echo 0 >"$FAILURES_FILE"
  log "OK $result"
  exit 0
fi

failures=$((failures + 1))
echo "$failures" >"$FAILURES_FILE"
log "FAIL $failures/$MAX_FAILURES $result"

if ((failures >= MAX_FAILURES)); then
  log "RESTART docker compose restart"
  # "restart" keeps the settings of the existing containers. "up" would recreate them without the access tokens.
  if output=$(cd "$APP_DIR" && docker compose restart 2>&1); then
    echo 0 >"$FAILURES_FILE"
    log "RESTARTED"
  else
    log "RESTART FAILED, trying again on the next run: ${output//$'\n'/ | }"
  fi
fi
exit 1
