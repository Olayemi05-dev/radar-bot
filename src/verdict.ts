// Plain-words messages: what the bot actually says to a user.
//
// Rules: short sentences, no jargon, numbers with commas, and the honest
// limit stated every time — the score reads Dexscreener pair data only, and
// does not check who holds the token or whether mint/freeze authority is live.

import type { PairFacts } from './dexscreener.ts';
import { SCORE_MODEL, type TokenScore } from './score.ts';

const usd = (n: number): string => `$${Math.round(n).toLocaleString('en-US')}`;

const VERDICT_LINE = {
  solid: '✅ Looks solid',
  careful: '⚠️ Be careful',
  risky: '🚨 High risk',
} as const;

export const START_TEXT = [
  "👋 I'm Radar Bot. I check new Solana tokens and tell you in plain words whether one looks solid or sketchy.",
  '',
  'Send me a token address like this:',
  '/check DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  '',
  'Or just paste a Solana mint address on its own and I will check it.',
  'Type /help to see everything I can do.',
].join('\n');

export const HELP_TEXT = [
  'Radar Bot — what I can do:',
  '',
  '/check <mint address> — check a Solana token and get a plain-words verdict.',
  '/start — what this bot is.',
  '/help — this list.',
  '',
  'You can also paste a Solana mint address on its own, no command needed.',
  '',
  'How the score works: I read the token’s biggest Solana pool on Dexscreener — liquidity, 24h volume, pair age, price moves, buys vs sells, and total value vs liquidity — and score it 0–100. 70+ looks solid, 45–69 means be careful, under 45 is high risk.',
  '',
  'What I do NOT check: who holds the token, or whether the mint/freeze authority is still live. Those need on-chain data. A good score is not a promise — always check for yourself before you buy anything.',
].join('\n');

/** One or two short lines on what people actually did with the coin in the last 24h. */
export function tradesLine(facts: PairFacts): string {
  const buys = facts.buys24h;
  const sells = facts.sells24h;
  const total = buys + sells;
  if (total === 0) {
    return '🛒 Trades in the last 24h: none that Dexscreener can see.';
  }
  const b = buys.toLocaleString('en-US');
  const s = sells.toLocaleString('en-US');
  const buyShare = buys / total;
  if (buyShare >= 0.55) {
    return `🛒 Trades in the last 24h: ${b} buys vs ${s} sells — more people buying than selling.`;
  }
  if (buyShare <= 0.45) {
    return `🛒 Trades in the last 24h: ${b} buys vs ${s} sells — more people selling than buying. That is worth a careful look.`;
  }
  return `🛒 Trades in the last 24h: ${b} buys vs ${s} sells — roughly even, about as many buying as selling.`;
}

/** The full /check reply for one token: verdict, reasons, numbers, link. */
export function checkMessage(facts: PairFacts, result: TokenScore): string {
  const lines: string[] = [];
  lines.push(`${VERDICT_LINE[result.verdict]} — ${facts.tokenName} (${facts.tokenSymbol})`);
  lines.push(`Score: ${result.score}/100`);
  lines.push('');
  for (const reason of result.reasons) lines.push(`• ${reason}`);
  lines.push('');
  lines.push(`💧 Liquidity: ${usd(facts.liquidityUsd)}`);
  lines.push(`📊 24h volume: ${usd(facts.volume24h)}`);
  lines.push(
    `🕐 Pair age: ${facts.pairAgeDays === null ? 'unknown' : `${facts.pairAgeDays} day${facts.pairAgeDays === 1 ? '' : 's'}`}`,
  );
  lines.push(
    `📈 24h price: ${facts.priceChange24h === null ? 'unknown' : `${facts.priceChange24h >= 0 ? '+' : ''}${facts.priceChange24h.toFixed(1)}%`}`,
  );
  if (facts.priceUsd !== null) lines.push(`💲 Price: $${facts.priceUsd}`);
  if (facts.marketCap !== null) lines.push(`🏷️ Market cap: ${usd(facts.marketCap)}`);
  lines.push(tradesLine(facts));
  lines.push('');
  lines.push(`🔗 ${facts.url}`);
  lines.push('');
  lines.push('This is not financial advice. I only read Dexscreener pool data — I do not check holders or mint authority.');
  const text = lines.join('\n');
  return text.length > 4000 ? `${text.slice(0, 3997)}...` : text;
}

/** Short reply when Dexscreener knows no Solana pair for the mint. */
export function notFoundMessage(mint: string): string {
  return [
    `I could not find a Solana trading pair for ${mint}.`,
    '',
    'Check the address is right and that the token actually trades on a Solana DEX (Raydium, Orca, PumpSwap…). Brand-new tokens can take a few minutes to show up on Dexscreener.',
  ].join('\n');
}

export const BAD_ADDRESS_TEXT = [
  "That doesn't look like a Solana mint address.",
  '',
  'Use /check followed by the token address, like:',
  '/check DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
].join('\n');

export const UNKNOWN_COMMAND_TEXT = "I don't know that command. Type /help to see what I can do.";

export const SCORE_MODEL_TEXT = `Score model ${SCORE_MODEL.version}: liquidity ${SCORE_MODEL.liquidityPoints}, volume ${SCORE_MODEL.volumePoints}, age ${SCORE_MODEL.agePoints}, price action ${SCORE_MODEL.pricePoints}, trade balance ${SCORE_MODEL.balancePoints}, FDV vs liquidity ${SCORE_MODEL.fdvPoints}.`;
