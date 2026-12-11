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

import { DexscreenerClient, isEvmAddress, isMintAddress, parseDexscreenerUrl, pickPair } from './dexscreener.ts';
import { JupiterClient } from './jupiter.ts';
import { RugCheckClient, lpLockedFor } from './rugcheck.ts';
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
  evmAddressMessage,
  fallbackMessage,
  nonSolanaMessage,
  notFoundMessage,
  type FallbackExtras,
  type SafetyExtras,
} from './verdict.ts';

export async function handleUpdate(
  update: TelegramUpdate,
  tg: TelegramClient,
  dex: DexscreenerClient,
  statsPath?: string,
  rug: RugCheckClient = new RugCheckClient(),
  jup: JupiterClient = new JupiterClient(),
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
    await resolveAndCheck(chatId, arg, tg, dex, statsPath, false, rug, jup);
    return;
  }
  if (command !== undefined && command.startsWith('/')) {
    await tg.sendMessage(chatId, UNKNOWN_COMMAND_TEXT);
    return;
  }
  // No command: a Dexscreener link, a mint address or a pair address is a
  // check; anything else gets the hint.
  await resolveAndCheck(chatId, text, tg, dex, statsPath, true, rug, jup);
}

/**
 * The checkable thing found inside a message, if any: a Dexscreener link,
 * an EVM-style address, or a Solana mint/pair address.
 */
export type ExtractedInput =
  | { kind: 'link'; chain: string; address: string }
  | { kind: 'evm'; address: string }
  | { kind: 'solana'; address: string };

/**
 * Find the first checkable thing inside a message that is not, as a whole,
 * a link or an address — a CA pasted with words around it ("check this CA:
 * <mint>"), a CA on its own line among other lines, or an EVM-style
 * address. Tokens are scanned in the order they appear, so the first
 * candidate wins. A Dexscreener URL wins over the address inside it, so a
 * non-Solana link still gets its "Solana only" answer. Punctuation people
 * leave around a pasted address (a trailing full stop, quotes, brackets)
 * is stripped first. Plain text with no address in it returns null.
 */
export function extractInput(text: string): ExtractedInput | null {
  for (const rawToken of text.split(/\s+/)) {
    const token = rawToken.replace(/^[([{<"']+/, '').replace(/[)\]}>"'.,;:!?]+$/, '');
    if (token === '') continue;
    const link = parseDexscreenerUrl(token);
    if (link !== null) return { kind: 'link', chain: link.chain, address: link.address };
    if (isEvmAddress(token)) return { kind: 'evm', address: token };
    if (isMintAddress(token)) return { kind: 'solana', address: token };
  }
  return null;
}

/**
 * Turn pasted text into a check. Accepts a Dexscreener link, a mint address
 * or a pair address. A link for another chain gets a plain "Solana only"
 * answer instead of a score. An EVM-style address gets a plain
 * "another chain" answer. When the whole text is none of those, the
 * message is scanned for an address inside it — a CA pasted with words
 * around it still gets checked. When `bare` is true (no /check typed),
 * text with nothing checkable in it gets the short hint rather than the
 * full bad-address reply.
 */
async function resolveAndCheck(
  chatId: number,
  input: string,
  tg: TelegramClient,
  dex: DexscreenerClient,
  statsPath?: string,
  bare = false,
  rug: RugCheckClient = new RugCheckClient(),
  jup: JupiterClient = new JupiterClient(),
): Promise<void> {
  const trimmed = input.trim();
  const link = parseDexscreenerUrl(trimmed);
  if (link !== null) {
    if (link.chain !== 'solana') {
      await tg.sendMessage(chatId, nonSolanaMessage(link.chain));
      return;
    }
    await checkAndReply(chatId, link.address, tg, dex, statsPath, rug, jup);
    return;
  }
  if (isMintAddress(trimmed)) {
    await checkAndReply(chatId, trimmed, tg, dex, statsPath, rug, jup);
    return;
  }
  if (isEvmAddress(trimmed)) {
    await tg.sendMessage(chatId, evmAddressMessage(trimmed));
    return;
  }
  const found = extractInput(trimmed);
  if (found !== null) {
    if (found.kind === 'link') {
      if (found.chain !== 'solana') {
        await tg.sendMessage(chatId, nonSolanaMessage(found.chain));
        return;
      }
      await checkAndReply(chatId, found.address, tg, dex, statsPath, rug, jup);
      return;
    }
    if (found.kind === 'evm') {
      await tg.sendMessage(chatId, evmAddressMessage(found.address));
      return;
    }
    await checkAndReply(chatId, found.address, tg, dex, statsPath, rug, jup);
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
  rug: RugCheckClient = new RugCheckClient(),
  jup: JupiterClient = new JupiterClient(),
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
  // Dexscreener first: it resolves a pair address to its mint, and lists
  // every Solana pair so the price can be sanity-checked below.
  let pairs;
  try {
    pairs = await dex.solanaPairs(address);
  } catch (err) {
    await tg.sendMessage(
      chatId,
      `I couldn't check that token just now — Dexscreener didn't answer me. Give it a minute and try again. (${err instanceof Error ? err.message : String(err)})`,
    );
    return;
  }
  if (pairs === null || pairs.length === 0) {
    // Dexscreener knows no pair — but Jupiter or RugCheck may still know
    // the token (Jmail had a Jupiter price and a RugCheck report while
    // Dexscreener returned nothing). Ask them before giving up: either
    // one knowing the token earns the user a basic read instead of a
    // dead end. Both knowing nothing is the only true not-found.
    const [rugSettled, jupSettled] = await Promise.allSettled([
      rug.getReport(address),
      jup.getTokenInfo(address),
    ]);
    const rugReport = rugSettled.status === 'fulfilled' ? rugSettled.value : null;
    const rugError = rugSettled.status === 'rejected';
    const jupInfo = jupSettled.status === 'fulfilled' ? jupSettled.value : null;
    const jupError = jupSettled.status === 'rejected';
    if (rugReport === null && jupInfo === null) {
      await tg.sendMessage(chatId, notFoundMessage(address));
      noteCheck(Date.now() - started, statsPath);
      return;
    }
    const extras: FallbackExtras = {
      jupiterPrice: jupInfo?.price ?? null,
      jupiterError: jupError,
      jupiterLiquidity: jupInfo?.liquidity ?? null,
      jupiterCreatedAtMs: jupInfo?.createdAtMs ?? null,
      jupiterLaunchpad: jupInfo?.launchpad ?? null,
      rugState: rugError ? 'error' : rugReport === null ? 'not-found' : 'ok',
      riskScore: rugReport?.riskScore ?? null,
      riskNames: rugReport?.risks.map((r) => r.name) ?? [],
      riskDanger: rugReport?.risks.some((r) => r.level === 'danger') ?? false,
      mintAuthorityLive: rugReport?.mintAuthorityLive ?? null,
      freezeAuthorityLive: rugReport?.freezeAuthorityLive ?? null,
      topHolderPct: rugReport?.topHolderPct ?? null,
      holders: rugReport?.holders ?? null,
    };
    await tg.sendMessage(chatId, fallbackMessage(address, extras));
    noteCheck(Date.now() - started, statsPath);
    return;
  }
  const mint = pairs[0]!.tokenMint;
  // RugCheck and Jupiter run in parallel and are fail-soft: either one
  // going down must never silence the bot — the reply still goes out with
  // the Dexscreener numbers and one honest line about what is missing.
  const [rugSettled, jupSettled] = await Promise.allSettled([rug.getReport(mint), jup.getPrice(mint)]);
  const rugReport = rugSettled.status === 'fulfilled' ? rugSettled.value : null;
  const rugError = rugSettled.status === 'rejected';
  const jupiterPrice = jupSettled.status === 'fulfilled' ? jupSettled.value : null;
  const jupiterError = jupSettled.status === 'rejected';

  // The pair to score: the biggest pool, unless Jupiter's price says its
  // price is nonsense — then the biggest pool priced in SOL or a stablecoin.
  const facts = pickPair(pairs, jupiterPrice);
  const priceFallback = facts !== pairs[0];
  // Agreement is judged against the BIGGEST pool's price — the one the bot
  // would have shown without the fallback — so a fallback still reads as
  // "Jupiter disagreed with the biggest pool", not as a match.
  const priceAgrees =
    jupiterPrice === null || pairs[0]!.priceUsd === null
      ? null
      : pairs[0]!.priceUsd / jupiterPrice >= 0.5 && pairs[0]!.priceUsd / jupiterPrice <= 2;

  const extras: SafetyExtras = {
    rugState: rugError ? 'error' : rugReport === null ? 'not-found' : 'ok',
    riskScore: rugReport?.riskScore ?? null,
    riskNames: rugReport?.risks.map((r) => r.name) ?? [],
    riskDanger: rugReport?.risks.some((r) => r.level === 'danger') ?? false,
    mintAuthorityLive: rugReport?.mintAuthorityLive ?? null,
    freezeAuthorityLive: rugReport?.freezeAuthorityLive ?? null,
    topHolderPct: rugReport?.topHolderPct ?? null,
    holders: rugReport?.holders ?? null,
    lpLockedPct: rugReport === null ? null : lpLockedFor(rugReport, facts.pairAddress),
    dexLabel: facts.dexId,
    jupiterPrice,
    jupiterError,
    priceAgrees,
    priceFallback,
  };
  const result = scoreToken(facts);
  await tg.sendMessage(chatId, checkMessage(facts, result, extras));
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
