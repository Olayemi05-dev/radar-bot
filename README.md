# Radar Bot

A Telegram bot that watches new Solana token launches and explains them in
plain words — so anyone can tell a solid launch from a trap before they ape in.

**Status:** ✅ LIVE — try it now at [@radarssol_scanbot](https://t.me/radarssol_scanbot).

Send `/start`, then `/check` with a Solana mint address, a pair address, or a Dexscreener link — or just paste any of those on its own. Demo: BONK scored 70/100.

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
| `/check <address or link>` | Score a Solana token and get a plain-words verdict. |
| `/new` | The 5 newest Solana launches, each with a quick read. |
| `/help` | The commands, and how the score works. |

You can also paste any of these on its own — no command needed:

- a Solana mint address (the token address),
- a Solana pair address (the address in a Dexscreener page URL),
- a Dexscreener link, like `https://dexscreener.com/solana/<pair address>`.

A pair address is resolved to its token before scoring. A Dexscreener link
for another chain (say PulseChain) gets a plain answer that the bot only
checks Solana tokens for now.

Example:

```
/check DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
```

## New launches (`/new`)

Type `/new` and the bot shows the 5 newest Solana launches, each with a
compact read: name and symbol, score out of 100 and one-line verdict,
price and liquidity, and the mint address on its own line so you can paste
it for a full `/check`.

The feed reads Dexscreener's token-profiles feed
(`token-profiles/latest/v1`, newest first) and runs each token through the
same check pipeline as `/check` — Dexscreener pairs, the 0–100 score, the
RugCheck safety read and the Jupiter second price. A token Dexscreener has
no pair for yet gets the same basic read as a `/check` fallback (Jupiter
price and liquidity, RugCheck risk) with "no pool yet" and no score.

Honest limit: the feed lists the newest tokens **with a Dexscreener
profile**, not literally every new pump.fun token — the bot says so in
every feed reply. A single token nobody can read is skipped, never
allowed to kill the whole feed. `/new` replies never count on the
private check counter.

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

### What each report shows

Beyond the score and its reasons, every `/check` reply shows:

- **Volume** across 24h / 6h / 1h / 5m, and **price change** across 24h / 6h / 1h — all from Dexscreener pair data.
- **Token age** in days, plus the date the pair was created.
- **Trades** in the last 24h: buys vs sells, and who is winning.
- **Safety check (RugCheck):** a risk score out of 100, whether the mint and freeze authority are still live, the biggest holder's share of supply, and how much of the checked pair's liquidity is locked.
- **Second price (Jupiter):** a live price from a second source, so one pool's price is never the only word on it. When Jupiter's price and the biggest pool's price disagree wildly, the bot shows the biggest pool priced in SOL or a stablecoin instead — a pool priced in a token nobody trades against can price a token nonsense-high, and the bot will not show that number.
- **X (Twitter)**: the token's linked X account when Dexscreener lists one,
  or a plain note when it doesn't — plus the project's website when one is
  listed.

A dash (—) means Dexscreener didn't report that window for this pair; the
bot never fills in a number it doesn't have. Two fields you won't see:
**ATH and Launch MC** — Dexscreener's public API doesn't publish them, so
the bot can't show them and won't guess them.

If Dexscreener has no trading pair for a token at all, the bot doesn't give
up: when Jupiter or RugCheck still know the token, it sends a basic read
instead — Jupiter's price, liquidity, created date and launchpad, plus the
RugCheck risk read — and says plainly there's no pool to score, so no
0–100 score that time. When neither source knows the token either, it says
so and suggests trying again later.

### What it does NOT check

The 0–100 score itself reads Dexscreener pair data only — RugCheck is
shown in the report, not folded into the score, so no token's verdict
changes overnight because of it. **A good score is not a promise** — the
bot says so in every reply. Always check for yourself before you buy
anything.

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

Note: watch mode still watches a list you choose rather than discovering
launches itself — the `/new` feed lists the newest tokens with a
Dexscreener profile, which is a snapshot when you ask, not a live stream
to alert on.

## Watchlist and price alerts (per chat)

Follow a token from inside Telegram — no env vars needed:

```
/watch <mint address>   follow a token in this chat
/unwatch <mint address> stop following it
/watchlist              what this chat follows, with last price and score
```

A mint, a pair address or a Dexscreener link all work, and a mint
pasted with words around it still gets found. Every 5 minutes the bot
re-checks each followed token and pings the chat when:

- its price moved 20% or more up or down since the last check, or
- its score moved 10 points or more, or newly reached 70.

One alert per crossing — the stored price and score are updated after
each round, so the same move never pings twice. A token with no pool
yet is still watched for its Jupiter price. Up to 10 tokens per chat.
Watchlists live in `watchlists.json` next to the bot (git-ignored, never
committed) and survive restarts. This is alerts and tracking only — the
bot never trades, holds no wallet and no keys.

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
  dexscreener.ts  Dexscreener client: Solana pairs per mint, 60s cache
  rugcheck.ts     RugCheck client: risk report per mint, 60s cache
  jupiter.ts      Jupiter client: second price per mint, 60s cache
  launches.ts     Newest launches: Dexscreener token-profiles feed, 60s cache
  score.ts        transparent 0–100 scorer, same spirit as the radar model
  verdict.ts      plain-words messages
  watch.ts        watchlist poller, off by default
  watchlists.ts   per-chat watchlists: storage, alert rules, /watch data
test/
  score.test.ts   unit tests (node --test)
  smoke.ts        live check against all three sources, no Telegram token needed
```

## Background

Radar Bot grows out of a token launch radar built for a make.fun bounty: a
category-calibrated model that scored new launches into a ranked board. The
radar scored sealed snapshots of pre-token protocols; the bot scores live
tokens one at a time from Dexscreener, with the same rules — documented
inputs, clamped values, no special cases, and a breakdown a reader can check
by hand.
