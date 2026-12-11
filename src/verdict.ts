// Messages: what the bot actually says to a user.
//
// Voice: a sharp researcher explaining a token to a friend — fuller
// sentences, a confident analyst tone, clean transitions. Still readable
// on a phone: no walls of text, and the /check reply stays well under
// Telegram's 4096-character cap. Numbers use commas. The honest limit is
// stated every time — the score reads Dexscreener pair data only, while
// the safety block reads RugCheck and Jupiter. What the bot cannot see
// (a token's all-time high, its launch market cap) is never guessed.

import type { PairFacts } from './dexscreener.ts';
import { SCORE_MODEL, type TokenScore, type Verdict } from './score.ts';
import { type WatchAlertReason, type WatchedEntry } from './watchlists.ts';

const usd = (n: number): string => `$${Math.round(n).toLocaleString('en-US')}`;

const VERDICT_LINE = {
  solid: '✅ Looks solid',
  careful: '⚠️ Be careful',
  risky: '🚨 High risk',
} as const;

/** One sentence after the score, in the bot's own voice, per verdict. */
const VERDICT_SUMMARY = {
  solid: 'The numbers hold up well — nothing here gives me a serious reason to worry.',
  careful:
    'There is real promise here, but a few things give me pause. Read the notes below before you decide anything.',
  risky:
    'I would tread very carefully with this one — the numbers point the wrong way on more than one front.',
} as const;

/** Sent the moment a real check starts, so the user knows the bot heard them before the numbers come back. */
export const CHECKING_TEXT =
  "On it — I'm pulling the numbers on that token now. Give me a moment and your read will be right here.";

/** Sent the moment a /new feed starts, so the user knows the bot heard them before the launches come back. */
export const NEW_CHECKING_TEXT =
  "🆕 Pulling the newest Solana launches — give me a moment and they'll be right here.";

/**
 * Where a stuck user can reach Olayemi05: his Telegram.
 * Kept in one place so the contact can change without touching the
 * messages that use it.
 */
export const SUPPORT_LINK = 'https://t.me/Olayemi05';

/** The /support reply: short, in the bot's voice, with a tappable link to Olayemi05. */
export const SUPPORT_TEXT = [
  "Stuck, or got a question I can't answer? Message Olayemi05 — he'll take it from here.",
  '',
  `💬 ${SUPPORT_LINK}`,
].join('\n');

/** One short line for dead-end replies, pointing a stuck user at /support. */
export const SUPPORT_LINE =
  'Still stuck? Type /support — Olayemi05 answers questions at https://t.me/Olayemi05.';

/** When the newest-launches feed itself doesn't answer. */
export const LAUNCHES_ERROR_TEXT =
  "I couldn't pull the newest launches just now — Dexscreener didn't answer me. Give it a minute and try /new again.\n\n" +
  SUPPORT_LINE;

/** When the feed answers but lists no Solana token at all. */
export const LAUNCHES_EMPTY_TEXT =
  "No new Solana launches with a Dexscreener profile right now — try /new again in a bit.";

/** One entry in a /new feed: a scored token, or one with no pool yet. */
export type LaunchEntry =
  | {
      kind: 'scored';
      name: string;
      symbol: string;
      mint: string;
      priceUsd: number | null;
      liquidityUsd: number;
      score: number;
      verdict: Verdict;
    }
  | { kind: 'fallback'; mint: string; priceUsd: number | null; liquidityUsd: number | null };

/**
 * The /new feed: one compact read per launch — name, score and verdict,
 * price and liquidity, and the mint on its own line so it can be pasted
 * for a full /check. A token with no pool yet gets "no pool yet" and no
 * score, never an invented one. The coverage limit is stated every time:
 * these are the newest tokens WITH a Dexscreener profile, not literally
 * every new launch.
 */
export function launchesMessage(entries: LaunchEntry[]): string {
  if (entries.length === 0) {
    return "I found the newest launches, but I couldn't read any of them just now — give it a minute and try /new again.";
  }
  const lines: string[] = [];
  lines.push('🆕 Newest Solana launches');
  lines.push('');
  entries.forEach((entry, i) => {
    if (entry.kind === 'scored') {
      lines.push(`${i + 1}. ${entry.name} (${entry.symbol}) — ${entry.score}/100 · ${VERDICT_LINE[entry.verdict]}`);
      const priceBit = entry.priceUsd === null ? 'price unknown' : `💲 ${fmtPrice(entry.priceUsd)}`;
      lines.push(`   ${priceBit} · 💧 ${usd(entry.liquidityUsd)}`);
    } else {
      const priceBit = entry.priceUsd === null ? 'no price listed yet' : `💲 ${fmtPrice(entry.priceUsd)}`;
      const liqBit = entry.liquidityUsd === null ? '' : ` · 💧 ${usd(entry.liquidityUsd)}`;
      lines.push(`${i + 1}. No pool yet — ${priceBit}${liqBit}`);
    }
    lines.push(`   ${entry.mint}`);
  });
  lines.push('');
  lines.push(
    'These are the newest tokens with a Dexscreener profile — not every new launch, just the ones Dexscreener lists. Paste any mint above for a full /check.',
  );
  const text = lines.join('\n');
  return text.length > 4000 ? `${text.slice(0, 3997)}...` : text;
}

export const START_TEXT = [
  "👋 Hi, I'm Radar Bot. I read new Solana tokens and give you a proper, plain-English take on them — what's solid, what's shaky, and why.",
  '',
  'Send me a token address like this:',
  '/check DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  '',
  "Or just paste a Solana mint address, a pair address, or a Dexscreener link on its own — no command needed, and I'll check it straight away.",
  '',
  'Or type /new to see the newest Solana launches.',
  '',
  'Or type /watch followed by a mint to follow a token — I’ll ping you here if its price moves 20% or its score moves 10 points.',
  '',
  'Stuck on something? Type /support and I’ll point you to Olayemi05.',
  '',
  'Type /help any time to see everything I can do.',
].join('\n');

export const HELP_TEXT = [
  "Here's what I can do for you:",
  '',
  '/check <mint address> — a full read on a Solana token: my score, the reasons behind it, and what trading looked like over the last 24 hours.',
  '/new — the 5 newest Solana launches, each with a quick read and the mint to paste for a full check.',
  '/watch <mint address> — follow a token in this chat. I’ll ping you here if its price moves 20% either way, its score moves 10 points, or it newly reaches 70. Up to 10 tokens per chat.',
  '/unwatch <mint address> — stop following a token.',
  '/watchlist — what this chat follows, each with its last price and score.',
  '/support — stuck, or got a question I can’t answer? Message Olayemi05 directly.',
  '/start — a quick hello, and how to use me.',
  '/help — this list.',
  '',
  "You can also paste any of these on its own — no command needed, I'll get straight to it:",
  '• a Solana mint address (the token address)',
  '• a Solana pair address (from a Dexscreener page URL)',
  '• a Dexscreener link, like https://dexscreener.com/solana/<pair address>',
  '',
  'How I score: I read the token’s biggest Solana pool on Dexscreener — the money in the pool, how much changed hands in the last day, how old the pair is, how the price moved, who was buying and who was selling, and how the token’s total value stacks up against its liquidity — and turn all of that into a score out of 100. 70 and above looks solid, 45–69 means be careful, and under 45 is high risk.',
  '',
  'Every report also carries a safety check from RugCheck — a risk score out of 100, whether the mint and freeze authority are still live, who the biggest holder is, and how much of the liquidity is locked — plus a second price from Jupiter, so one pool’s price is never the only word on it. Dexscreener still doesn’t publish a token’s all-time high or its launch market cap, so you won’t see those two in my report — I never guess a number I don’t have. If Dexscreener has no trading pair for a token yet, I’ll still tell you what Jupiter and RugCheck know about it — just without a score, since there’s no pool to score. A good score is a good sign, never a promise. Always check for yourself before you buy anything.',
].join('\n');

/** A line on what people actually did with the coin in the last 24h. */
export function tradesLine(facts: PairFacts): string {
  const buys = facts.buys24h;
  const sells = facts.sells24h;
  const total = buys + sells;
  if (total === 0) {
    return '🛒 Trades in the last 24h: none that Dexscreener can see — quiet to the point of silence, which tells its own story.';
  }
  const b = buys.toLocaleString('en-US');
  const s = sells.toLocaleString('en-US');
  const buyShare = buys / total;
  if (buyShare >= 0.55) {
    return `🛒 Trades in the last 24h: ${b} buys vs ${s} sells — more people buying than selling, and the tape is backing them up.`;
  }
  if (buyShare <= 0.45) {
    return `🛒 Trades in the last 24h: ${b} buys vs ${s} sells — more people selling than buying. That is worth a careful look before you put any money in.`;
  }
  return `🛒 Trades in the last 24h: ${b} buys vs ${s} sells — roughly even, about as many buying as selling, so the market hasn't really picked a side yet.`;
}

/** A price move as "+12.3%" / "-4.5%", or "—" when Dexscreener doesn't report it. */
function pct(value: number | null): string {
  if (value === null) return '—';
  return `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`;
}

/** A money amount, or "—" when Dexscreener doesn't report it. */
function money(value: number | null): string {
  return value === null ? '—' : usd(value);
}

/** A date like "16 Jul 2025", in UTC, from a millisecond timestamp. */
function formatDate(ms: number): string {
  const d = new Date(ms);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** The socials + website lines: X (Twitter) first, then the website when one is listed. */
export function socialsLines(facts: PairFacts): string[] {
  const lines: string[] = [];
  if (facts.twitterUrl !== null) {
    lines.push(`🐦 X (Twitter): ${facts.twitterUrl}`);
  } else {
    lines.push('🐦 X (Twitter): no link listed on Dexscreener — worth checking before you trust the project.');
  }
  if (facts.websiteUrl !== null) {
    lines.push(`🌐 Website: ${facts.websiteUrl}`);
  }
  return lines;
}

/** The safety data a check reply carries, built by the handler from RugCheck + Jupiter. */
export interface SafetyExtras {
  /** 'ok' = RugCheck reported; 'not-found' = RugCheck has never seen the token; 'error' = RugCheck didn't answer. */
  rugState: 'ok' | 'not-found' | 'error';
  /** RugCheck score_normalised, the 0-100 risk gauge. Null when the report omits it. */
  riskScore: number | null;
  /** Names of the risks RugCheck flagged, biggest first. */
  riskNames: string[];
  /** True when any flagged risk is danger-level, not just a warning. */
  riskDanger: boolean;
  /** Mint authority: true = still live, false = revoked, null = report doesn't say. */
  mintAuthorityLive: boolean | null;
  /** Freeze authority: true = still live, false = revoked, null = report doesn't say. */
  freezeAuthorityLive: boolean | null;
  /** Share of supply the single biggest holder owns, in per cent. */
  topHolderPct: number | null;
  /** Total holder count, when RugCheck reports it. */
  holders: number | null;
  /** Liquidity-locked percentage for the checked pair's own market. Null when not listed. */
  lpLockedPct: number | null;
  /** The DEX of the checked pair, for the liquidity clause. */
  dexLabel: string;
  /** Jupiter's live price, or null when Jupiter lists no price for the token. */
  jupiterPrice: number | null;
  /** True when Jupiter didn't answer at all. */
  jupiterError: boolean;
  /** Jupiter vs the shown pair's price: true = they agree, false = they don't, null = no comparison possible. */
  priceAgrees: boolean | null;
  /** True when the shown pair was picked because the biggest pool's price disagreed with Jupiter. */
  priceFallback: boolean;
}

/** A small price as "$0.00141" — full decimals for cheap tokens, two for dear ones. */
function fmtPrice(p: number): string {
  if (p >= 1) return `$${p.toFixed(2)}`;
  if (p >= 0.01) return `$${p.toFixed(4)}`;
  return `$${Number(p.toPrecision(3))}`;
}

/** The "Safety check:" block: RugCheck risk read + Jupiter second price, in the bot's voice. */
export function safetyLines(extras: SafetyExtras): string[] {
  const lines: string[] = [];
  if (extras.rugState === 'error') {
    lines.push(
      "🔒 Safety check: the risk check didn't answer this time — the numbers above are Dexscreener only, so check the holders yourself before you buy.",
    );
  } else if (extras.rugState === 'not-found') {
    lines.push(
      "🔒 Safety check: RugCheck has no report for this token yet, so I can't tell you who holds it or whether the mint authority is live.",
    );
  } else {
    const bits: string[] = [];
    if (extras.riskScore !== null) {
      const riskWord =
        extras.riskNames.length === 0
          ? 'no red flags'
          : extras.riskNames.length === 1
            ? extras.riskDanger
              ? `one red flag (${extras.riskNames[0]})`
              : `one warning (${extras.riskNames[0]})`
            : `${extras.riskNames.length} warnings (${extras.riskNames.slice(0, 2).join(', ')})`;
      bits.push(`risk ${extras.riskScore}/100 — ${riskWord}`);
    }
    if (extras.mintAuthorityLive === false && extras.freezeAuthorityLive === false) {
      bits.push('Mint and freeze authority are both gone, so no one can mint more or freeze your tokens.');
    } else {
      if (extras.mintAuthorityLive === true) {
        bits.push('Mint authority is still live — new tokens can be minted.');
      }
      if (extras.freezeAuthorityLive === true) {
        bits.push('Freeze authority is still live — tokens can be frozen.');
      }
    }
    if (extras.topHolderPct !== null) {
      const holdersBit =
        extras.holders !== null ? ` across ${extras.holders.toLocaleString('en-US')} holders` : '';
      bits.push(`Biggest holder owns ${extras.topHolderPct.toFixed(1)}% of supply${holdersBit}.`);
    }
    if (extras.lpLockedPct !== null) {
      bits.push(`The ${extras.dexLabel} liquidity is ~${Math.round(extras.lpLockedPct)}% locked.`);
    }
    lines.push(
      bits.length > 0
        ? `🔒 Safety check (RugCheck): ${bits.join(' ')}`
        : '🔒 Safety check (RugCheck): the report came back, but with nothing I can read — take that as a reason to look closer yourself.',
    );
  }
  if (extras.jupiterPrice !== null) {
    if (extras.priceAgrees === true) {
      lines.push(`💲 Second price (Jupiter): ${fmtPrice(extras.jupiterPrice)} — matches Dexscreener, so the price you're seeing is solid.`);
    } else if (extras.priceAgrees === false) {
      lines.push(
        extras.priceFallback
          ? `💲 Second price (Jupiter): ${fmtPrice(extras.jupiterPrice)} — that didn't match the biggest pool's price, so I used the biggest pool priced in SOL instead.`
          : `💲 Second price (Jupiter): ${fmtPrice(extras.jupiterPrice)} — that doesn't line up with Dexscreener's price, so treat the price with a bit of caution.`,
      );
    } else {
      lines.push(`💲 Second price (Jupiter): ${fmtPrice(extras.jupiterPrice)}.`);
    }
  } else if (extras.jupiterError) {
    lines.push("💲 Second price (Jupiter): didn't answer this time.");
  }
  return lines;
}

/** The full /check reply for one token: verdict, reasons, numbers, safety check, link. */
export function checkMessage(facts: PairFacts, result: TokenScore, extras?: SafetyExtras): string {
  const lines: string[] = [];
  lines.push(`${VERDICT_LINE[result.verdict]}: ${facts.tokenName} (${facts.tokenSymbol})`);
  lines.push(`My score: ${result.score} out of 100`);
  lines.push(VERDICT_SUMMARY[result.verdict]);
  lines.push('');
  lines.push('Why I say that:');
  for (const reason of result.reasons) lines.push(`• ${reason}`);
  lines.push('');
  lines.push('The numbers behind the score:');
  lines.push(`💧 Liquidity: ${usd(facts.liquidityUsd)}`);
  lines.push(
    `📊 Volume — 24h: ${usd(facts.volume24h)} · 6h: ${money(facts.volume6h)} · 1h: ${money(facts.volume1h)} · 5m: ${money(facts.volume5m)}`,
  );
  lines.push(
    `📈 Price change — 24h: ${pct(facts.priceChange24h)} · 6h: ${pct(facts.priceChange6h)} · 1h: ${pct(facts.priceChange1h)}`,
  );
  lines.push(
    facts.pairAgeDays === null || facts.pairCreatedAtMs === null
      ? '🕐 Token age: unknown'
      : `🕐 Token age: ${facts.pairAgeDays} day${facts.pairAgeDays === 1 ? '' : 's'} (created ${formatDate(facts.pairCreatedAtMs)})`,
  );
  if (facts.priceUsd !== null) lines.push(`💲 Price: $${facts.priceUsd}`);
  if (facts.marketCap !== null) lines.push(`🏷️ Market cap: ${usd(facts.marketCap)}`);
  lines.push(tradesLine(facts));
  if (extras !== undefined) {
    lines.push('');
    for (const line of safetyLines(extras)) lines.push(line);
  }
  lines.push('');
  for (const line of socialsLines(facts)) lines.push(line);
  lines.push('');
  lines.push(`🔗 ${facts.url}`);
  lines.push('');
  lines.push(
    extras !== undefined
      ? 'This is not financial advice — just one read of the market, the safety check and a second price. A good score is a good sign, never a promise. Always do your own checking before you buy anything.'
      : 'This is not financial advice — just one read of the pool data. I only see what Dexscreener shows me, and I don’t check who holds the token or whether the mint authority is still live. Always do your own checking before you buy anything.',
  );
  const text = lines.join('\n');
  return text.length > 4000 ? `${text.slice(0, 3997)}...` : text;
}

/** Reply when Dexscreener knows no Solana pair for the address. */
export function notFoundMessage(input: string): string {
  return [
    `I couldn't find a Solana trading pair for ${input}, so there's nothing for me to score yet.`,
    '',
    "It's worth double-checking what you pasted — I take a token mint address, a pair address, or a Dexscreener link, and the token has to actually trade on a Solana DEX like Raydium, Orca or PumpSwap. Brand-new tokens can take a few minutes to show up on Dexscreener, so if it only just launched, give it a little time and try again.",
    '',
    SUPPORT_LINE,
  ].join('\n');
}

/** What the fallback reply can show, when Dexscreener has no pair but Jupiter or RugCheck know the token. */
export interface FallbackExtras {
  /** Jupiter's price, or null when Jupiter lists no price for the token. */
  jupiterPrice: number | null;
  /** True when Jupiter didn't answer at all. */
  jupiterError: boolean;
  /** Liquidity in USD from Jupiter, or null when Jupiter doesn't report it. */
  jupiterLiquidity: number | null;
  /** Created date in ms from Jupiter, or null when Jupiter doesn't report it. */
  jupiterCreatedAtMs: number | null;
  /** Launchpad from Jupiter (e.g. "pump.fun"), or null. */
  jupiterLaunchpad: string | null;
  /** 'ok' = RugCheck reported; 'not-found' = RugCheck has never seen the token; 'error' = RugCheck didn't answer. */
  rugState: 'ok' | 'not-found' | 'error';
  /** RugCheck score_normalised, the 0-100 risk gauge. Null when the report omits it. */
  riskScore: number | null;
  /** Names of the risks RugCheck flagged. */
  riskNames: string[];
  /** True when any flagged risk is danger-level, not just a warning. */
  riskDanger: boolean;
  /** Mint authority: true = still live, false = revoked, null = report doesn't say. */
  mintAuthorityLive: boolean | null;
  /** Freeze authority: true = still live, false = revoked, null = report doesn't say. */
  freezeAuthorityLive: boolean | null;
  /** Share of supply the single biggest holder owns, in per cent. */
  topHolderPct: number | null;
  /** Total holder count, when RugCheck reports it. */
  holders: number | null;
}

/**
 * The "basic read" reply for a token Dexscreener has no trading pair for,
 * when Jupiter or RugCheck still know it. No 0–100 score — there is no pool
 * to score — and only numbers the sources actually returned. What a source
 * did not return is said plainly, never guessed.
 */
export function fallbackMessage(input: string, extras: FallbackExtras): string {
  const lines: string[] = [];
  lines.push(
    `I found this token, but Dexscreener has no trading pair for ${input} — so there's no pool for me to score, and I can't give you a score out of 100 this time.`,
  );
  lines.push('');
  lines.push("Here's what I could find instead:");
  if (extras.jupiterPrice !== null) {
    lines.push(`💲 Price (Jupiter): ${fmtPrice(extras.jupiterPrice)}`);
  } else if (extras.jupiterError) {
    lines.push("💲 Price: Jupiter didn't answer this time, so I have no price to show you.");
  } else {
    lines.push('💲 Price: Jupiter lists no price for this token.');
  }
  if (extras.jupiterLiquidity !== null) {
    lines.push(`💧 Liquidity (Jupiter): ${usd(extras.jupiterLiquidity)}`);
  }
  if (extras.jupiterCreatedAtMs !== null || extras.jupiterLaunchpad !== null) {
    const createdBit =
      extras.jupiterCreatedAtMs !== null ? `created ${formatDate(extras.jupiterCreatedAtMs)}` : 'created date unknown';
    const launchBit =
      extras.jupiterLaunchpad !== null ? `, launched on ${extras.jupiterLaunchpad}` : '';
    lines.push(`🕐 Token age: ${createdBit}${launchBit}`);
  }
  if (extras.rugState === 'error') {
    lines.push("🔒 Safety check: the risk check didn't answer this time, so I can't tell you who holds it or whether the mint authority is live.");
  } else if (extras.rugState === 'not-found') {
    lines.push("🔒 Safety check: RugCheck has no report for this token yet, so I can't tell you who holds it or whether the mint authority is live.");
  } else {
    const bits: string[] = [];
    if (extras.riskScore !== null) {
      const riskWord =
        extras.riskNames.length === 0
          ? 'no red flags'
          : extras.riskNames.length === 1
            ? extras.riskDanger
              ? `one red flag (${extras.riskNames[0]})`
              : `one warning (${extras.riskNames[0]})`
            : `${extras.riskNames.length} warnings (${extras.riskNames.slice(0, 2).join(', ')})`;
      bits.push(`risk ${extras.riskScore}/100 — ${riskWord}`);
    }
    if (extras.mintAuthorityLive === false && extras.freezeAuthorityLive === false) {
      bits.push('Mint and freeze authority are both gone, so no one can mint more or freeze your tokens.');
    } else {
      if (extras.mintAuthorityLive === true) {
        bits.push('Mint authority is still live — new tokens can be minted.');
      }
      if (extras.freezeAuthorityLive === true) {
        bits.push('Freeze authority is still live — tokens can be frozen.');
      }
    }
    if (extras.topHolderPct !== null) {
      const holdersBit =
        extras.holders !== null ? ` across ${extras.holders.toLocaleString('en-US')} holders` : '';
      bits.push(`Biggest holder owns ${extras.topHolderPct.toFixed(1)}% of supply${holdersBit}.`);
    }
    lines.push(
      bits.length > 0
        ? `🔒 Safety check (RugCheck): ${bits.join(' ')}`
        : '🔒 Safety check (RugCheck): the report came back, but with nothing I can read — take that as a reason to look closer yourself.',
    );
  }
  lines.push('');
  lines.push(
    'No pool means no score — and no price move, volume or trades to read either. If the token only just launched, give it a little time and try again: once it trades on a Solana DEX I can give you the full read.',
  );
  lines.push('');
  lines.push(
    'This is not financial advice — just what Jupiter and RugCheck could tell me about a token Dexscreener has no pair for. Always do your own checking before you buy anything.',
  );
  lines.push('');
  lines.push(SUPPORT_LINE);
  const text = lines.join('\n');
  return text.length > 4000 ? `${text.slice(0, 3997)}...` : text;
}

/** Reply when a pasted Dexscreener link is for a chain the bot doesn't cover. */
export function nonSolanaMessage(chain: string): string {
  return [
    `That one is on ${chain} — and I only check Solana tokens for now, so I can't score it for you.`,
    '',
    "Paste me a Solana mint address, a Solana pair address, or a Dexscreener link from the solana pages and I'll get straight to it.",
  ].join('\n');
}

/** Reply when a pasted address is an EVM-style (0x) address, not a Solana one. */
export function evmAddressMessage(address: string): string {
  return [
    `That address ${address} looks like it's from another chain — the 0x at the start is the giveaway, that's how Ethereum and PulseChain addresses look — and I only check Solana tokens for now, so I can't score it for you.`,
    '',
    "If the token also trades on Solana, paste me its Solana mint address, a Solana pair address, or a Dexscreener link from the solana pages and I'll get straight to it.",
  ].join('\n');
}

export const WATCH_USAGE_TEXT = [
  'To watch a token, send /watch followed by a Solana mint address, a pair address, or a Dexscreener link — like this:',
  '/watch DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  '',
  "I'll ping you here if its price moves 20% either way or its score moves 10 points.",
].join('\n');

/** Reply when /watch names a token Dexscreener has no pair for and Jupiter/RugCheck don't know either. */
export function watchNotFoundMessage(input: string): string {
  return `I couldn't find that token anywhere — no Solana trading pair for ${input} on Dexscreener, and neither Jupiter nor RugCheck know it either. If it only just launched, give it a little time and try /watch again.`;
}

/** Confirmation when a token joins the chat's watchlist. */
export function watchAddedMessage(name: string, symbol: string, priceUsd: number | null, score: number | null): string {
  const label = symbol === '' ? name : `${name} (${symbol})`;
  const priceBit = priceUsd === null ? 'no price listed yet' : fmtPrice(priceUsd);
  const scoreBit = score === null ? 'no pool to score yet' : `score ${score}/100`;
  return [
    `👀 Watching ${label} — ${priceBit}, ${scoreBit}.`,
    '',
    "I'll ping you here if the price moves 20% either way or the score moves 10 points. Send /unwatch followed by the mint to stop following it.",
  ].join('\n');
}

/** Reply when /watch names a token the chat already follows. */
export function watchAlreadyMessage(name: string, symbol: string): string {
  const label = symbol === '' ? name : `${name} (${symbol})`;
  return `You're already watching ${label} — nothing changed. /watchlist shows everything you're following.`;
}

/** Reply when a chat already follows the maximum number of tokens. */
export function watchFullMessage(limit: number): string {
  return `Your watchlist is full — ${limit} tokens is the most I follow in one chat. /unwatch one first, then add the new one.`;
}

/** Confirmation when a token leaves the chat's watchlist. */
export function watchRemovedMessage(name: string, symbol: string): string {
  const label = symbol === '' ? name : `${name} (${symbol})`;
  return `Stopped watching ${label} — I won't ping you about it any more.`;
}

/** Reply when /unwatch names a token the chat doesn't follow. */
export const WATCH_NOT_ON_LIST_TEXT =
  "That token isn't on your watchlist — /watchlist shows what you're following.";

/** Reply when /watchlist is asked in a chat that follows nothing. */
export const WATCHLIST_EMPTY_TEXT =
  "You're not watching any tokens yet — /watch followed by a mint starts following one, and I'll ping you here if its price moves 20% or its score moves 10 points.";

/**
 * The /watchlist reply: what the chat follows, each with the price and
 * score the poller last saw (refreshed every few minutes), and the mint
 * so it can be unwatched. A token with no pool yet shows that plainly
 * instead of a score.
 */
export function watchlistMessage(entries: WatchedEntry[]): string {
  if (entries.length === 0) return WATCHLIST_EMPTY_TEXT;
  const lines: string[] = [];
  lines.push('👀 Your watchlist');
  lines.push('');
  entries.forEach((entry, i) => {
    const label = entry.symbol === '' ? entry.name : `${entry.name} (${entry.symbol})`;
    const priceBit = entry.priceUsd === null ? 'price unknown' : `💲 ${fmtPrice(entry.priceUsd)}`;
    const scoreBit = entry.score === null ? 'no pool yet' : `${entry.score}/100`;
    lines.push(`${i + 1}. ${label} — ${scoreBit} · ${priceBit}`);
    lines.push(`   ${entry.mint}`);
  });
  lines.push('');
  lines.push(
    "Prices and scores refresh every few minutes. I'll ping you here if a price moves 20% or a score moves 10 points — /unwatch followed by a mint stops following one.",
  );
  const text = lines.join('\n');
  return text.length > 4000 ? `${text.slice(0, 3997)}...` : text;
}

/**
 * One watchlist alert: what moved, and by how much. The price line
 * always says which way and how far; the score line says the same, and
 * a token newly reaching solid gets its own line. The mint is included
 * so the reader knows exactly which token moved.
 */
export function watchAlertMessage(
  name: string,
  symbol: string,
  mint: string,
  reasons: WatchAlertReason[],
): string {
  const label = symbol === '' ? name : `${name} (${symbol})`;
  const lines: string[] = [`🔔 ${label} moved`];
  for (const reason of reasons) {
    if (reason.kind === 'price') {
      const direction = reason.pct >= 0 ? 'up' : 'down';
      const pct = Math.abs(reason.pct);
      const pctText = pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
      lines.push(
        `💲 Price: ${fmtPrice(reason.to)} — ${direction} ${pctText} from ${fmtPrice(reason.from)}.`,
      );
    } else if (reason.kind === 'score') {
      const direction = reason.to > reason.from ? 'up' : 'down';
      const points = Math.abs(reason.to - reason.from);
      lines.push(`📊 Score: ${reason.to}/100 — ${direction} ${points} point${points === 1 ? '' : 's'} from ${reason.from}.`);
    } else {
      lines.push(`📊 Score: ${reason.score}/100 — just crossed into solid territory.`);
    }
  }
  lines.push('');
  lines.push(`Mint: ${mint}`);
  lines.push('Paste the mint for a full /check if you want the whole read.');
  const text = lines.join('\n');
  return text.length > 4000 ? `${text.slice(0, 3997)}...` : text;
}

export const BAD_ADDRESS_TEXT = [
  "That doesn't look like something I can check — I need a Solana mint address, a pair address, or a Dexscreener link. An address is usually a long string of letters and numbers, 32 to 44 characters.",
  '',
  'Try /check followed by one of those, like this:',
  '/check DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  '',
  "Or just paste it on its own and I'll check it.",
].join('\n');

export const UNKNOWN_COMMAND_TEXT = "Hmm, I don't know that command — type /help and I'll show you everything I can do.";

export const SCORE_MODEL_TEXT = `Score model ${SCORE_MODEL.version}: liquidity ${SCORE_MODEL.liquidityPoints}, volume ${SCORE_MODEL.volumePoints}, age ${SCORE_MODEL.agePoints}, price action ${SCORE_MODEL.pricePoints}, trade balance ${SCORE_MODEL.balancePoints}, FDV vs liquidity ${SCORE_MODEL.fdvPoints}.`;
