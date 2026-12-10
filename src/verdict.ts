// Messages: what the bot actually says to a user.
//
// Voice: a sharp researcher explaining a token to a friend — fuller
// sentences, a confident analyst tone, clean transitions. Still readable
// on a phone: no walls of text, and the /check reply stays well under
// Telegram's 4096-character cap. Numbers use commas. The honest limit is
// stated every time — the score reads Dexscreener pair data only, and does
// not check who holds the token or whether mint/freeze authority is live.

import type { PairFacts } from './dexscreener.ts';
import { SCORE_MODEL, type TokenScore } from './score.ts';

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

export const START_TEXT = [
  "👋 Hi, I'm Radar Bot. I read new Solana tokens and give you a proper, plain-English take on them — what's solid, what's shaky, and why.",
  '',
  'Send me a token address like this:',
  '/check DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  '',
  "Or just paste a Solana mint address, a pair address, or a Dexscreener link on its own — no command needed, and I'll check it straight away.",
  '',
  'Type /help any time to see everything I can do.',
].join('\n');

export const HELP_TEXT = [
  "Here's what I can do for you:",
  '',
  '/check <mint address> — a full read on a Solana token: my score, the reasons behind it, and what trading looked like over the last 24 hours.',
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
  "What I can't see: who holds the token, or whether the mint and freeze authority are still live — that takes on-chain data I don't have yet. Dexscreener also doesn't publish a token's all-time high or its launch market cap, so you won't see those two in my report — I never guess a number I don't have. A good score is a good sign, never a promise. Always check for yourself before you buy anything.",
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

/** The full /check reply for one token: verdict, reasons, numbers, link. */
export function checkMessage(facts: PairFacts, result: TokenScore): string {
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
  lines.push('');
  for (const line of socialsLines(facts)) lines.push(line);
  lines.push('');
  lines.push(`🔗 ${facts.url}`);
  lines.push('');
  lines.push(
    'This is not financial advice — just one read of the pool data. I only see what Dexscreener shows me, and I don’t check who holds the token or whether the mint authority is still live. Always do your own checking before you buy anything.',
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
  ].join('\n');
}

/** Reply when a pasted Dexscreener link is for a chain the bot doesn't cover. */
export function nonSolanaMessage(chain: string): string {
  return [
    `That one is on ${chain} — and I only check Solana tokens for now, so I can't score it for you.`,
    '',
    "Paste me a Solana mint address, a Solana pair address, or a Dexscreener link from the solana pages and I'll get straight to it.",
  ].join('\n');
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
