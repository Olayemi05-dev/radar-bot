// Radar Bot entrypoint: long polling, graceful shutdown.
//
// Run it:
//   TELEGRAM_BOT_TOKEN=<token from @BotFather> node src/main.ts
//
// Commands:
//   /start            welcome + how to use /check
//   /check <input>    score a Solana token, plain-words verdict
//   /new              the 5 newest Solana launches, each with a quick read
//   /watch <input>    follow a token in this chat: alert on a 20% price
//                     move, a 10-point score move, or newly reaching 70
//   /unwatch <input>  stop following a token
//   /watchlist        what this chat follows, with last price and score
//   /help             the commands
// A bare input is treated as /check. An input is a Solana mint address, a
// Solana pair address, or a Dexscreener link — a pair address is resolved
// to its token, and a link for another chain gets a plain "Solana only"
// answer. Everything else gets a short pointer to /help.
//
// What one message means and what the bot answers lives in handler.ts; this
// file owns the loop. The loop never dies on a bad update or a network
// blip: it logs the error, waits a few seconds, and polls again. It only
// exits on a bad bot token (checked once at startup with getMe) or on
// SIGINT/SIGTERM. Every network call also has a client-side timeout, so a
// stalled connection is cut off and retried instead of hanging the loop
// forever while the process looks alive.

import { readConfig } from './config.ts';
import { DexscreenerClient } from './dexscreener.ts';
import { handleUpdate, startWatchlistPoller } from './handler.ts';
import { JupiterClient } from './jupiter.ts';
import { LaunchesClient } from './launches.ts';
import { RugCheckClient } from './rugcheck.ts';
import { TelegramClient, type TelegramUpdate } from './telegram.ts';
import { startWatch } from './watch.ts';
import { WatchlistStore } from './watchlists.ts';

const POLL_TIMEOUT_SECONDS = 30;
const RETRY_DELAY_MS = 5_000;

async function main(): Promise<void> {
  const config = readConfig();
  const tg = new TelegramClient(config.botToken);
  const dex = new DexscreenerClient();
  const rug = new RugCheckClient();
  const jup = new JupiterClient();
  const launches = new LaunchesClient();

  const me = await tg.getMe();
  console.log(`radar-bot: connected as @${me.username ?? 'unknown'} (id ${me.id})`);

  // Per-chat watchlists (the /watch commands): a token is re-checked
  // every 5 minutes and its chat is alerted on a 20% price move, a
  // 10-point score move, or newly reaching 70. This is separate from
  // the env-based watch mode below, which keeps working as it is.
  const watchlists = new WatchlistStore();
  startWatchlistPoller(watchlists, tg, dex, rug, jup);

  startWatch(dex, tg, {
    enabled: config.watchEnabled,
    chatId: config.watchChatId,
    mints: config.watchMints,
    minScore: config.watchMinScore,
    intervalSeconds: config.watchIntervalSeconds,
  });

  let offset = 0;
  let stopping = false;
  const stop = (): void => {
    if (!stopping) {
      stopping = true;
      console.log('radar-bot: stopping…');
    }
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  console.log('radar-bot: polling for messages…');
  while (!stopping) {
    let updates: TelegramUpdate[];
    try {
      updates = await tg.getUpdates(offset, POLL_TIMEOUT_SECONDS);
    } catch (err) {
      console.error(`radar-bot: poll failed: ${err instanceof Error ? err.message : String(err)}`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      continue;
    }
    for (const update of updates) {
      offset = Math.max(offset, update.update_id + 1);
      try {
        await handleUpdate(update, tg, dex, undefined, rug, jup, launches, watchlists);
      } catch (err) {
        console.error(`radar-bot: update ${update.update_id} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  console.log('radar-bot: stopped.');
  // Exit outright: a stopped bot must never linger as a process that
  // looks alive while answering nobody — the watchdog only checks the
  // process exists, so a zombie would fool it into never restarting us.
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error(`radar-bot: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
});
