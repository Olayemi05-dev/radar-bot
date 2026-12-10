// Smoke test: fetch two real Solana tokens from Dexscreener and print the
// score + verdict message for each. No Telegram token needed.
// Run with: node test/smoke.ts

import { DexscreenerClient } from '../src/dexscreener.ts';
import { scoreToken } from '../src/score.ts';
import { recordCheck } from '../src/stats.ts';
import { checkMessage } from '../src/verdict.ts';

const TOKENS = [
  { label: 'BONK', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' },
  { label: 'Wrapped SOL', mint: 'So11111111111111111111111111111111111111112' },
  // TWO (TwoStrangers): a mint, and the same token reached via its pair address.
  { label: 'TWO (mint)', mint: '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump' },
  { label: 'TWO (pair address)', mint: 'HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo' },
];

const dex = new DexscreenerClient();
for (const token of TOKENS) {
  const started = Date.now();
  const facts = await dex.bestSolanaPair(token.mint);
  const elapsedS = ((Date.now() - started) / 1000).toFixed(1);
  if (facts === null) {
    console.log(`${token.label}: no Solana pair found on Dexscreener (answered in ${elapsedS}s)`);
    continue;
  }
  const result = scoreToken(facts);
  console.log(`--- ${token.label} (${token.mint}) ---`);
  console.log(`Dexscreener answered in ${elapsedS}s`);
  console.log(`score: ${result.score}/100 (${result.verdict})`);
  console.log(checkMessage(facts, result));
  console.log('');
  // Same counter the live bot records per completed check.
  console.log(`check counter: #${recordCheck().checks}`);
  console.log('');
}
console.log('smoke test done.');
