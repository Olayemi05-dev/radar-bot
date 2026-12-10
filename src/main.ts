// Radar Bot entrypoint: long polling, command routing, graceful shutdown.
//
// Run it:
//   TELEGRAM_BOT_TOKEN=<token from @BotFather> node src/main.ts
//
// Commands:
//   /start            welcome + how to use /check
//   /check <mint>     score a Solana token, plain-words verdict
//   /help             the commands
// A bare Solana mint address (no command) is treated as /check.
// Everything else gets a short pointer to /help.
//
// The loop never dies on a bad update or a network blip: it logs the error,
// waits a few seconds, and polls again. It only exits on a bad bot token
// (checked once at startup with getMe) or on SIGINT/SIGTERM.

import { readConfig } from './config.ts';
import { DexscreenerClient, isMintAddress } from './dexscreener.ts';
import { scoreToken } from './score.ts';
import { TelegramClient, type TelegramUpdate } from './telegram.ts';
import {
  BAD_ADDRESS_TEXT,
  HELP_TEXT,
  START_TEXT,
  UNKNOWN_COMMAND_TEXT,
  checkMessage,
  notFoundMessage,
} from './verdict.ts';
import { startWatch } from './watch.ts';

const POLL_TIMEOUT_SECONDS = 30;
const RETRY_DELAY_MS = 5_000;

async function handleUpdate(
  update: TelegramUpdate,
  tg: TelegramClient,
  dex: DexscreenerClient,
): Promise<void> {
  const message = update.message;
  if (message === undefined || message.text === undefined) return;
  const chatId = message.chat.id;
  const text = message.text.trim();
  if (text === '') return;

  const [command, ...rest] = text.split(/\s+/);
  const arg = rest.join(' ').trim();

  if (command === '/start') {
    await tg.sendMessage(chatId, START_TEXT);
    return;
  }
  if (command === '/help') {
    await tg.sendMessage(chatId, HELP_TEXT);
    return;
  }
  if (command === '/check') {
    if (arg === '' || !isMintAddress(arg)) {
      await tg.sendMessage(chatId, BAD_ADDRESS_TEXT);
      return;
    }
    await checkAndReply(chatId, arg, tg, dex);
    return;
  }
  if (command !== undefined && command.startsWith('/')) {
    await tg.sendMessage(chatId, UNKNOWN_COMMAND_TEXT);
    return;
  }
  // No command: a bare mint address is a check, anything else gets the hint.
  if (isMintAddress(text)) {
    await checkAndReply(chatId, text, tg, dex);
    return;
  }
  await tg.sendMessage(chatId, "Send me a Solana mint address and I'll check it — or type /help to see what I can do.");
}

async function checkAndReply(
  chatId: number,
  mint: string,
  tg: TelegramClient,
  dex: DexscreenerClient,
): Promise<void> {
  let facts;
  try {
    facts = await dex.bestSolanaPair(mint);
  } catch (err) {
    await tg.sendMessage(
      chatId,
      `I couldn't check that token just now — Dexscreener didn't answer me. Give it a minute and try again. (${err instanceof Error ? err.message : String(err)})`,
    );
    return;
  }
  if (facts === null) {
    await tg.sendMessage(chatId, notFoundMessage(mint));
    return;
  }
  const result = scoreToken(facts);
  await tg.sendMessage(chatId, checkMessage(facts, result));
}

async function main(): Promise<void> {
  const config = readConfig();
  const tg = new TelegramClient(config.botToken);
  const dex = new DexscreenerClient();

  const me = await tg.getMe();
  console.log(`radar-bot: connected as @${me.username ?? 'unknown'} (id ${me.id})`);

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
        await handleUpdate(update, tg, dex);
      } catch (err) {
        console.error(`radar-bot: update ${update.update_id} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  console.log('radar-bot: stopped.');
}

main().catch((err: unknown) => {
  console.error(`radar-bot: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
});
