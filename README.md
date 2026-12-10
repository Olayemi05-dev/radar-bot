# Radar Bot

A Telegram bot that watches new Solana token launches and explains them in
plain words — so anyone can tell a solid launch from a trap before they ape in.

**Status:** ✅ LIVE — try it now at [@radarssol_scanbot](https://t.me/radarssol_scanbot).

Send `/start`, then `/check` with a Solana mint address — or just paste a mint on its own. Demo: BONK scored 70/100.

Built for [Merry Shipmas](https://merryshipmas.com) (Dec 12–19, 2026).

## Who it's for

People in Telegram groups who hear about a new token and don't know how to
check it — degens, community members, ambassadors. You paste a token address,
Radar Bot reads the market data and answers in one message, in plain language.

## How to run it

Requires Node.js 22.6 or newer. No dependencies — `node` alone runs it.

```bash
# 1. Get a bot token: open Telegram, message @BotFather, send /newbot,
#    follow the prompts. It gives you a token like 123456:ABC-DEF...
cp .env.example .env
# 2. Paste the token into .env as TELEGRAM_BOT_TOKEN=...
# 3. Run it:
node src/main.ts
```

Or without a `.env` file:

```bash
TELEGRAM_BOT_TOKEN=<your token> node src/main.ts
```

## Commands

| Command | What it does |
| --- | --- |
| `/start` | Welcome, and how to use `/check`. |
| `/check <mint address>` | Score a Solana token and get a plain-words verdict. |
| `/help` | The commands, and how the score works. |

You can also paste a Solana mint address on its own — no command needed.

Example:

```
/check DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
```

## What the verdict means

The bot reads the token's biggest Solana pool on
[Dexscreener](https://dexscreener.com) and scores it 0–100:

- **70+ — Looks solid.** Nothing in the data screams danger.
- **45–69 — Be careful.** Some things look thin or odd.
- **Under 45 — High risk.** Several warnings at once, or one very bad one.

The score comes from six parts, all from Dexscreener pair data, all clamped
so no single wild number sets the score (see `src/score.ts` — the constants
are in one place and the breakdown is returned with every score):

| Part | Points | What it measures |
| --- | --- | --- |
| Liquidity | 30 | Money in the pool (log scale, $1k–$10M) |
| 24h volume | 20 | How much traded in the last day (log scale) |
| Pair age | 15 | Days since the pair was created (full at 90 days) |
| Price action | 15 | 24h move — calm is good, wild swings cost points |
| Trade balance | 10 | Buys vs sells in 24h — heavy selling costs points |
| FDV vs liquidity | 10 | Total value vs the money backing it — thin is risky |

No token name is ever special-cased: the same function scores every mint.

### What it does NOT check

Dexscreener does not expose who holds the token, or whether the mint or
freeze authority is still live. Those need on-chain data and are out of scope
for this version. **A good score is not a promise** — the bot says so in every
reply. Always check for yourself before you buy anything.

## Watch mode (optional, off by default)

Watch a list of mints and get an alert when one scores well. Set in `.env`:

```bash
WATCH_ENABLED=true
WATCH_CHAT_ID=123456789          # your user id, or a group id starting with -
WATCH_MINTS=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263,So11111111111111111111111111111111111111112
WATCH_MIN_SCORE=70               # alert at this score or higher
WATCH_INTERVAL_SECONDS=300       # check every 5 minutes
```

It alerts when a watched token first clears the bar, or when its score moves
by 10 or more. Scores live in memory only — restarting the bot forgets what
it already alerted.

Note: Dexscreener's public API has no "newest pairs" feed (its
token-profiles and token-boosts endpoints 404), so watch mode watches a list
you choose rather than discovering launches itself.

## Tests

```bash
npm test          # unit tests for the scorer, mint check and messages
npm run smoke     # live check: fetches BONK and SOL from Dexscreener and prints their verdicts
```

## Project layout

```
src/
  main.ts         entrypoint: long polling, command routing, shutdown
  config.ts       env vars only, never a hardcoded token
  telegram.ts     Telegram Bot API client (getUpdates, sendMessage)
  dexscreener.ts  Dexscreener client: best Solana pair per mint, 60s cache
  score.ts        transparent 0–100 scorer, same spirit as the radar model
  verdict.ts      plain-words messages
  watch.ts        watchlist poller, off by default
test/
  score.test.ts   unit tests (node --test)
  smoke.ts        live Dexscreener check, no Telegram token needed
```

## Background

Radar Bot grows out of a token launch radar built for a make.fun bounty: a
category-calibrated model that scored new launches into a ranked board. The
radar scored sealed snapshots of pre-token protocols; the bot scores live
tokens one at a time from Dexscreener, with the same rules — documented
inputs, clamped values, no special cases, and a breakdown a reader can check
by hand.
