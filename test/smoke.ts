// Smoke test: fetch four real Solana tokens from Dexscreener, RugCheck
// and Jupiter and print the score + verdict message for each. No Telegram
// token needed. Run with: node test/smoke.ts
//
// NOTE: this records one check per token in the live counter
// (stats.json), the same counter the bot records per completed check.
// Restore stats.json from its backup afterwards so the real count is
// not inflated by smoke runs.

import { DexscreenerClient, pickPair } from '../src/dexscreener.ts';
import { JupiterClient } from '../src/jupiter.ts';
import { RugCheckClient, lpLockedFor } from '../src/rugcheck.ts';
import { scoreToken } from '../src/score.ts';
import { recordCheck } from '../src/stats.ts';
import { checkMessage, type SafetyExtras } from '../src/verdict.ts';

const TOKENS = [
  { label: 'BONK', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' },
  { label: 'Wrapped SOL', mint: 'So11111111111111111111111111111111111111112' },
  // TWO (TwoStrangers): a mint, and the same token reached via its pair address.
  { label: 'TWO (mint)', mint: '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump' },
  { label: 'TWO (pair address)', mint: 'HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo' },
];

const dex = new DexscreenerClient();
const rug = new RugCheckClient();
const jup = new JupiterClient();

for (const token of TOKENS) {
  const started = Date.now();
  const pairs = await dex.solanaPairs(token.mint);
  const elapsedS = ((Date.now() - started) / 1000).toFixed(1);
  if (pairs === null || pairs.length === 0) {
    console.log(`${token.label}: no Solana pair found on Dexscreener (answered in ${elapsedS}s)`);
    continue;
  }
  const mint = pairs[0]!.tokenMint;
  const [rugSettled, jupSettled] = await Promise.allSettled([rug.getReport(mint), jup.getPrice(mint)]);
  const rugReport = rugSettled.status === 'fulfilled' ? rugSettled.value : null;
  const rugError = rugSettled.status === 'rejected';
  const jupiterPrice = jupSettled.status === 'fulfilled' ? jupSettled.value : null;
  const jupiterError = jupSettled.status === 'rejected';

  const facts = pickPair(pairs, jupiterPrice);
  const priceFallback = facts !== pairs[0];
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
  console.log(`--- ${token.label} (${token.mint}) ---`);
  console.log(`Dexscreener answered in ${elapsedS}s`);
  console.log(`score: ${result.score}/100 (${result.verdict})`);
  console.log(checkMessage(facts, result, extras));
  console.log('');
  // Same counter the live bot records per completed check.
  console.log(`check counter: #${recordCheck().checks}`);
  console.log('');
}
console.log('smoke test done.');
