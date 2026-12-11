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

import { DexscreenerClient, isEvmAddress, isMintAddress, parseDexscreenerUrl, pickPair, type PairFacts } from './dexscreener.ts';
import { JupiterClient, type JupiterTokenInfo } from './jupiter.ts';
import { LaunchesClient } from './launches.ts';
import { RugCheckClient, lpLockedFor } from './rugcheck.ts';
import { scoreToken, type TokenScore } from './score.ts';
import { recordCheck } from './stats.ts';
import { TelegramClient, type TelegramUpdate } from './telegram.ts';
import {
  BAD_ADDRESS_TEXT,
  CHECKING_TEXT,
  HELP_TEXT,
  LAUNCHES_EMPTY_TEXT,
  LAUNCHES_ERROR_TEXT,
  NEW_CHECKING_TEXT,
  START_TEXT,
  UNKNOWN_COMMAND_TEXT,
  checkMessage,
  evmAddressMessage,
  fallbackMessage,
  launchesMessage,
  nonSolanaMessage,
  notFoundMessage,
  type FallbackExtras,
  type LaunchEntry,
  type SafetyExtras,
} from './verdict.ts';

export async function handleUpdate(
  update: TelegramUpdate,
  tg: TelegramClient,
  dex: DexscreenerClient,
  statsPath?: string,
  rug: RugCheckClient = new RugCheckClient(),
  jup: JupiterClient = new JupiterClient(),
  launches: LaunchesClient = new LaunchesClient(),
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
  if (command === '/new') {
    await newLaunches(chatId, tg, dex, rug, jup, launches);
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

/**
 * What one token check found, before any message is sent. The caller
 * decides what to say and whether it counts — /check sends the full
 * reply and counts it, /new takes the compact line and never counts it.
 */
export type CheckOutcome =
  | { kind: 'scored'; facts: PairFacts; result: TokenScore; extras: SafetyExtras }
  | { kind: 'fallback'; address: string; extras: FallbackExtras }
  | { kind: 'not-found'; address: string }
  | { kind: 'error'; message: string };

/**
 * Run the whole check pipeline for one address — Dexscreener pairs,
 * then RugCheck + Jupiter in parallel, with the Jupiter fallback when
 * Dexscreener has no pair — and return what it found instead of
 * sending anything. When `jupiterInfo` is given (the /new feed fetches
 * Jupiter once for all five tokens), it is used instead of calling
 * Jupiter again for this token; `undefined` means call Jupiter as usual.
 */
export async function checkToken(
  address: string,
  dex: DexscreenerClient,
  rug: RugCheckClient,
  jup: JupiterClient,
  jupiterInfo?: JupiterTokenInfo | null,
): Promise<CheckOutcome> {
  // Dexscreener first: it resolves a pair address to its mint, and lists
  // every Solana pair so the price can be sanity-checked below.
  let pairs;
  try {
    pairs = await dex.solanaPairs(address);
  } catch (err) {
    return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  if (pairs === null || pairs.length === 0) {
    // Dexscreener knows no pair — but Jupiter or RugCheck may still know
    // the token (Jmail had a Jupiter price and a RugCheck report while
    // Dexscreener returned nothing). Ask them before giving up: either
    // one knowing the token earns the user a basic read instead of a
    // dead end. Both knowing nothing is the only true not-found.
    const jupPromise =
      jupiterInfo !== undefined ? Promise.resolve(jupiterInfo) : jup.getTokenInfo(address);
    const [rugSettled, jupSettled] = await Promise.allSettled([rug.getReport(address), jupPromise]);
    const rugReport = rugSettled.status === 'fulfilled' ? rugSettled.value : null;
    const rugError = rugSettled.status === 'rejected';
    const jupInfo = jupSettled.status === 'fulfilled' ? jupSettled.value : null;
    const jupError = jupSettled.status === 'rejected';
    if (rugReport === null && jupInfo === null) {
      return { kind: 'not-found', address };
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
    return { kind: 'fallback', address, extras };
  }
  const mint = pairs[0]!.tokenMint;
  // RugCheck and Jupiter run in parallel and are fail-soft: either one
  // going down must never silence the bot — the reply still goes out with
  // the Dexscreener numbers and one honest line about what is missing.
  const jupPricePromise =
    jupiterInfo !== undefined ? Promise.resolve(jupiterInfo?.price ?? null) : jup.getPrice(mint);
  const [rugSettled, jupSettled] = await Promise.allSettled([rug.getReport(mint), jupPricePromise]);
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
  return { kind: 'scored', facts, result, extras };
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
  const outcome = await checkToken(address, dex, rug, jup);
  switch (outcome.kind) {
    case 'error':
      await tg.sendMessage(
        chatId,
        `I couldn't check that token just now — Dexscreener didn't answer me. Give it a minute and try again. (${outcome.message})`,
      );
      return;
    case 'not-found':
      await tg.sendMessage(chatId, notFoundMessage(address));
      noteCheck(Date.now() - started, statsPath);
      return;
    case 'fallback':
      await tg.sendMessage(chatId, fallbackMessage(address, outcome.extras));
      noteCheck(Date.now() - started, statsPath);
      return;
    case 'scored':
      await tg.sendMessage(chatId, checkMessage(outcome.facts, outcome.result, outcome.extras));
      noteCheck(Date.now() - started, statsPath);
      return;
  }
}

/** How many launches one /new shows. */
const FEED_SIZE = 5;

/**
 * The /new feed: the newest Solana launches, each with a compact read.
 * The five tokens are checked in parallel through the same pipeline as
 * /check, and one bad token is skipped — it never kills the whole feed.
 * A feed reply never counts on the private check counter.
 */
async function newLaunches(
  chatId: number,
  tg: TelegramClient,
  dex: DexscreenerClient,
  rug: RugCheckClient,
  jup: JupiterClient,
  launches: LaunchesClient,
): Promise<void> {
  try {
    await tg.sendMessage(chatId, NEW_CHECKING_TEXT);
  } catch (err) {
    console.error(
      `radar-bot: could not send the launches note: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let mints: string[];
  try {
    mints = await launches.getLatestSolana(FEED_SIZE);
  } catch (err) {
    console.error(
      `radar-bot: newest launches failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    await tg.sendMessage(chatId, LAUNCHES_ERROR_TEXT);
    return;
  }
  if (mints.length === 0) {
    await tg.sendMessage(chatId, LAUNCHES_EMPTY_TEXT);
    return;
  }
  // One Jupiter call for all five, so the keyless 0.5 req/s limit is
  // never tripped by five tokens at once. A failed batch just means each
  // token checks Jupiter the slow way, one call at a time.
  let jupInfos: Map<string, JupiterTokenInfo | null> | null = null;
  try {
    jupInfos = await jup.getTokenInfos(mints);
  } catch (err) {
    console.error(
      `radar-bot: Jupiter batch for the feed failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    jupInfos = null;
  }
  const settled = await Promise.allSettled(
    mints.map((mint) => checkToken(mint, dex, rug, jup, jupInfos?.get(mint) ?? undefined)),
  );
  const entries: LaunchEntry[] = [];
  for (let i = 0; i < mints.length; i++) {
    const result = settled[i]!;
    if (result.status === 'rejected') continue;
    const outcome = result.value;
    if (outcome.kind === 'scored') {
      entries.push({
        kind: 'scored',
        name: outcome.facts.tokenName,
        symbol: outcome.facts.tokenSymbol,
        mint: outcome.facts.tokenMint,
        priceUsd: outcome.facts.priceUsd,
        liquidityUsd: outcome.facts.liquidityUsd,
        score: outcome.result.score,
        verdict: outcome.result.verdict,
      });
    } else if (outcome.kind === 'fallback') {
      entries.push({
        kind: 'fallback',
        mint: mints[i]!,
        priceUsd: outcome.extras.jupiterPrice,
        liquidityUsd: outcome.extras.jupiterLiquidity,
      });
    }
    // 'not-found' and 'error' are skipped: one token nobody can read
    // must never kill the feed for the rest.
  }
  await tg.sendMessage(chatId, launchesMessage(entries));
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
