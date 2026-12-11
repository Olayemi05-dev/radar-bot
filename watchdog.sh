#!/bin/bash
# Radar Bot watchdog.
#
# Keeps @radarssol_scanbot alive. The bot runs as a backgrounded nohup
# process, which dies silently on a VM restart/replacement, so this script
# checks for it and restarts it via run-bot.sh when it is gone.
#
# Usage: watchdog.sh
#   Exit 0, prints "radar-bot: running (pid N)" when the bot is alive.
#   Exit 0, prints "radar-bot: restarted (pid N)" and appends to bot.log
#   when it had to restart it.
#   Exit 1, prints an error, when the bot is down AND the restart failed.
#
# Safe to run as often as you like: it never starts a second copy.
set -u
cd "$(dirname "$0")"

if pgrep -fx "node src/main.ts" >/dev/null 2>&1; then
  echo "radar-bot: running (pid $(pgrep -fx 'node src/main.ts' | head -1))"
  exit 0
fi

echo "radar-bot: down at $(date -u '+%Y-%m-%dT%H:%M:%SZ'), restarting…" >> bot.log
nohup ./run-bot.sh >> bot.log 2>&1 &
sleep 8
if pgrep -fx "node src/main.ts" >/dev/null 2>&1; then
  echo "radar-bot: restarted (pid $(pgrep -fx 'node src/main.ts' | head -1))"
  exit 0
fi

echo "radar-bot: restart FAILED at $(date -u '+%Y-%m-%dT%H:%M:%SZ')" >> bot.log
echo "radar-bot: restart failed — see bot.log" >&2
exit 1
