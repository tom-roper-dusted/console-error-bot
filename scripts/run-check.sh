#!/usr/bin/env bash

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
LOG_DIR="$REPO_DIR/logs"
LOCK_DIR="$REPO_DIR/.cron-lock"

mkdir -p "$LOG_DIR"

# cron runs with a minimal PATH, so add the usual node install locations.
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
NODE_BIN="${NODE_BIN:-$(command -v node)}"

if [ -z "$NODE_BIN" ]; then
  printf '[%s] node was not found on PATH. Set NODE_BIN in the crontab line.\n' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" >> "$LOG_DIR/cron.log"
  exit 1
fi

# A crash or power loss can leave the lock behind forever, silently skipping
# every future run. Treat a lock older than 90 minutes as stale.
if [ -d "$LOCK_DIR" ] && [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +90 2>/dev/null)" ]; then
  printf '[%s] Removing stale lock (older than 90 minutes).\n' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" >> "$LOG_DIR/cron.log"
  rmdir "$LOCK_DIR" 2>/dev/null || rm -rf "$LOCK_DIR"
fi

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  printf '[%s] Skipping run because a previous run is still active.\n' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" >> "$LOG_DIR/cron.log"
  exit 0
fi

cleanup() {
  rmdir "$LOCK_DIR"
}

trap cleanup EXIT

cd "$REPO_DIR" || exit 1

printf '\n[%s] Starting check.\n' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" >> "$LOG_DIR/cron.log"
"$NODE_BIN" "$REPO_DIR/src/index.js" >> "$LOG_DIR/cron.log" 2>&1
