#!/bin/bash
# Radar Bot launcher.
#
# Fetches a FRESH Telegram surrogate token from the Secure Vault at every
# start and runs the bot with it. The surrogate is held only in a shell
# variable and the bot process environment — it is never echoed, logged, or
# written to any file. The raw bot token is never visible here: the egress
# layer swaps the surrogate for the real token on approved requests to
# api.telegram.org.
#
# The surrogate must be used UNQUOTED in the URL path: the bot builds
# https://api.telegram.org/bot<token>/... and the egress swap only
# recognises the literal "hsurr:..." string. (Percent-encoding it makes
# Telegram see the surrogate as the token and answer 404.)
set -e
cd "$(dirname "$0")"

TOKEN=$(python3 -c "import sys; sys.path.insert(0, '/opt/muse/skills/custom-connector-setup/bin'); from dynamic_credentials import dynamic_credential_entry; print(dynamic_credential_entry('custom.telegram')['surrogate'], end='')")
if [ -z "$TOKEN" ]; then
  echo "radar-bot: could not obtain a Telegram credential from the vault" >&2
  exit 1
fi
export TELEGRAM_BOT_TOKEN="$TOKEN"
unset TOKEN
exec node src/main.ts
