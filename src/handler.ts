// Update handling: routing a Telegram message to a reply.
//
// Split out of main.ts so the routing can be unit-tested without starting
// the poll loop. main.ts owns the loop; this file owns what one message
// means and what the bot answers.
//
// A real check answers twice: a short "on it" note the moment the input is
// recognised, then the verdict once Dexscreener has answered. The note is
// only for real checks — /start, /help, bad addresses and non-Solana links
// get their single reply without it.

import { DexscreenerClient, isMintAddress, parseDexscreenerUrl } from './dexscreener.ts';
import { scoreToken } from './score.ts';
import { recordCheck } from './stats.ts';
import { TelegramClient, type TelegramUpdate } from './telegram.ts';
import {
  BAD_ADDRESS_TEXT,
  CHECKING_TEXT,
  HELP_TEXT,
  START_TEXT,
  UNKNOWN_COMMAND_TEXT,
  checkMessage,
  nonSolanaMessage,
  notFoundMessage,
} from './verdict.ts';

export async function handleUpdate(
  update: TelegramUpdate,
  tg: TelegramClient,
  dex: DexscreenerClient,
  statsPath?: string,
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
    if (arg === '') {
      await tg.sendMessage(chatId, BAD_ADDRESS_TEXT);
      return;
    }
    await resolveAndCheck(chatId, arg, tg, dex, statsPath);
    return;
  }
  if (command !== undefined && command.startsWith('/')) {
    await tg.sendMessage(chatId, UNKNOWN_COMMAND_TEXT);
    return;
  }
  // No command: a Dexscreener link, a mint address or a pair address is a
  // check; anything else gets the hint.
  await resolveAndCheck(chatId, text, tg, dex, statsPath, true);
}

/**
 * Turn pasted text into a check. Accepts a Dexscreener link, a mint address
 * or a pair address. A link for another chain gets a plain "Solana only"
 * answer instead of a score. When `bare` is true (no /check typed), text
 * that is none of those gets the short hint rather than the full bad-address
 * reply.
 */
async function resolveAndCheck(
  chatId: number,
  input: string,
  tg: TelegramClient,
  dex: DexscreenerClient,
  statsPath?: string,
  bare = false,
): Promise<void> {
  const trimmed = input.trim();
  const link = parseDexscreenerUrl(trimmed);
  if (link !== null) {
    if (link.chain !== 'solana') {
      await tg.sendMessage(chatId, nonSolanaMessage(link.chain));
      return;
    }
    await checkAndReply(chatId, link.address, tg, dex, statsPath);
    return;
  }
  if (isMintAddress(trimmed)) {
    await checkAndReply(chatId, trimmed, tg, dex, statsPath);
    return;
  }
  await tg.sendMessage(
    chatId,
    bare
      ? "Send me a Solana mint address, a pair address or a Dexscreener link and I'll check it — or type /help to see what I can do."
      : BAD_ADDRESS_TEXT,
  );
}

async function checkAndReply(
  chatId: number,
  address: string,
  tg: TelegramClient,
  dex: DexscreenerClient,
  statsPath?: string,
): Promise<void> {
  const started = Date.now();
  // Answer at once, before the Dexscreener call, so the user is never left
  // wondering whether the bot heard them. A failed note must not block the
  // check itself, so it is logged and swallowed here.
  try {
    await tg.sendMessage(chatId, CHECKING_TEXT);
  } catch (err) {
    console.error(
      `radar-bot: could not send the checking note: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let facts;
  try {
    facts = await dex.bestSolanaPair(address);
  } catch (err) {
    await tg.sendMessage(
      chatId,
      `I couldn't check that token just now — Dexscreener didn't answer me. Give it a minute and try again. (${err instanceof Error ? err.message : String(err)})`,
    );
    return;
  }
  if (facts === null) {
    await tg.sendMessage(chatId, notFoundMessage(address));
    noteCheck(Date.now() - started, statsPath);
    return;
  }
  const result = scoreToken(facts);
  await tg.sendMessage(chatId, checkMessage(facts, result));
  noteCheck(Date.now() - started, statsPath);
}

/**
 * Count one completed check and log the running total and how long the
 * check took, for the owner. A check counts once Dexscreener answered — a
 * scored token or a token with no pair. Dexscreener errors and non-check
 * replies do not count. A counter failure must never break the reply, so
 * it is swallowed here.
 */
export function noteCheck(elapsedMs: number, statsPath?: string): void {
  try {
    const stats = statsPath === undefined ? recordCheck() : recordCheck(statsPath);
    console.log(`radar-bot: check #${stats.checks} done in ${(elapsedMs / 1000).toFixed(1)}s`);
  } catch (err) {
    console.error(
      `radar-bot: could not record check: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
