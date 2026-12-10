// Radar Bot's scorer, in the spirit of the make.fun token radar (model radar-2).
//
// The radar scored pre-token protocols from a sealed snapshot: a category
// multiple from live-token protocols, then growth, maturity and breadth
// multipliers, every input clamped and every constant in one place so a
// reader could check the arithmetic by hand.
//
// The bot scores one LIVE token at a time from Dexscreener pair data, so
// the inputs are different — but the rules are the same:
//   - every input comes from Dexscreener and is named below;
//   - every input is clamped, so no single wild number sets the score;
//   - no token name is ever special-cased: the same function scores every mint;
//   - the breakdown is returned with the score, so a reader can check it.
//
// Inputs (all from the token's best Solana pair on Dexscreener):
//   liquidityUsd    pool liquidity in USD — how much money backs the price
//   volume24h       trading volume in the last 24h in USD — is anyone trading it
//   priceChange24h  price move in the last 24h, per cent — wild swings are a warning
//   pairAgeDays     days since the pair was created — new pairs are unproven
//   buys24h/sells24h trades in the last 24h — heavy selling is a warning
//   fdv             fully diluted valuation in USD — compared with liquidity:
//                   a huge FDV on a thin pool means the price is easy to move
//
// What the score does NOT check: who holds the token, and whether the mint
// or freeze authority is still live. Dexscreener does not expose those, and
// they need on-chain data. The verdict says so. Never trust a score alone.
//
// Score: 0 to 100.
//   >= 70  Looks solid   — nothing in the data screams danger
//   45-69  Be careful    — some things look thin or odd
//   < 45   High risk     — several warnings at once, or one very bad one

import type { PairFacts } from './dexscreener.ts';

/** The model's constants, in one place, so a reader can check any score by hand. */
export const SCORE_MODEL = {
  version: 'radar-bot-1',
  liquidityPoints: 30,
  liquidityFloorUsd: 1_000, // log10 floor: below this, zero liquidity points
  liquidityCeilingUsd: 10_000_000, // log10 ceiling: above this, full points
  volumePoints: 20,
  volumeFloorUsd: 100,
  volumeCeilingUsd: 1_000_000,
  agePoints: 15,
  ageFullDays: 90, // a pair 90 days old gets full age points
  pricePoints: 15,
  priceCalmPct: 10, // moves within +/-10% in 24h get full price points
  priceWildPct: 200, // moves of +/-200% or more get zero price points
  balancePoints: 10,
  fdvPoints: 10,
  fdvRatioGood: 5, // FDV up to 5x liquidity gets full points
  fdvRatioBad: 100, // FDV 100x liquidity or more gets zero points
  solidAt: 70,
  carefulAt: 45,
} as const;

export type Verdict = 'solid' | 'careful' | 'risky';

/** One sub-score: what it measured, what it gave, and why. */
export interface SubScore {
  name: string;
  points: number;
  max: number;
  note: string;
}

export interface TokenScore {
  score: number;
  verdict: Verdict;
  parts: SubScore[];
  reasons: string[];
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** A log-scale sub-score: `value` between `floor` and `ceiling` maps linearly to 0..max. */
function logScore(value: number, floor: number, ceiling: number, max: number): number {
  if (value <= 0) return 0;
  const f = Math.log10(Math.max(value, 1));
  return max * clamp01((f - Math.log10(floor)) / (Math.log10(ceiling) - Math.log10(floor)));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** The verdict a score earns. */
export function verdictFor(score: number): Verdict {
  if (score >= SCORE_MODEL.solidAt) return 'solid';
  if (score >= SCORE_MODEL.carefulAt) return 'careful';
  return 'risky';
}

/** Score one token's pair facts. Same function, same constants, every mint. */
export function scoreToken(facts: PairFacts): TokenScore {
  const m = SCORE_MODEL;
  const parts: SubScore[] = [];

  const liquidityPts = logScore(facts.liquidityUsd, m.liquidityFloorUsd, m.liquidityCeilingUsd, m.liquidityPoints);
  parts.push({
    name: 'liquidity',
    points: round1(liquidityPts),
    max: m.liquidityPoints,
    note: `$${Math.round(facts.liquidityUsd).toLocaleString('en-US')} in the pool`,
  });

  const volumePts = logScore(facts.volume24h, m.volumeFloorUsd, m.volumeCeilingUsd, m.volumePoints);
  parts.push({
    name: 'volume',
    points: round1(volumePts),
    max: m.volumePoints,
    note: `$${Math.round(facts.volume24h).toLocaleString('en-US')} traded in 24h`,
  });

  const ageDays = facts.pairAgeDays ?? 0;
  const agePts = m.agePoints * clamp01(ageDays / m.ageFullDays);
  parts.push({
    name: 'age',
    points: round1(agePts),
    max: m.agePoints,
    note: facts.pairAgeDays === null ? 'pair age unknown' : `pair is ${ageDays} day${ageDays === 1 ? '' : 's'} old`,
  });

  const move = facts.priceChange24h === null ? 0 : Math.abs(facts.priceChange24h);
  const pricePts = m.pricePoints * clamp01(1 - (move - m.priceCalmPct) / (m.priceWildPct - m.priceCalmPct));
  parts.push({
    name: 'price action',
    points: round1(pricePts),
    max: m.pricePoints,
    note:
      facts.priceChange24h === null
        ? '24h price move unknown'
        : `price moved ${facts.priceChange24h >= 0 ? '+' : ''}${round1(facts.priceChange24h)}% in 24h`,
  });

  const totalTrades = facts.buys24h + facts.sells24h;
  const buyShare = totalTrades > 0 ? facts.buys24h / totalTrades : 0.5;
  const balancePts = m.balancePoints * (1 - Math.abs(buyShare - 0.5) * 2);
  parts.push({
    name: 'trade balance',
    points: round1(balancePts),
    max: m.balancePoints,
    note:
      totalTrades === 0
        ? 'no trades in 24h'
        : `${facts.buys24h.toLocaleString('en-US')} buys vs ${facts.sells24h.toLocaleString('en-US')} sells in 24h`,
  });

  let fdvPts: number;
  let fdvNote: string;
  if (facts.fdv === null || facts.liquidityUsd <= 0) {
    fdvPts = m.fdvPoints / 2;
    fdvNote = 'FDV unknown, scored neutral';
  } else {
    const ratio = facts.fdv / facts.liquidityUsd;
    fdvPts =
      m.fdvPoints *
      clamp01(1 - (Math.log10(Math.max(ratio, 1)) - Math.log10(m.fdvRatioGood)) / (Math.log10(m.fdvRatioBad) - Math.log10(m.fdvRatioGood)));
    fdvNote = `FDV is ${round1(ratio)}x the pool liquidity`;
  }
  parts.push({ name: 'fdv vs liquidity', points: round1(fdvPts), max: m.fdvPoints, note: fdvNote });

  const score = Math.round(parts.reduce((sum, p) => sum + p.points, 0));
  const verdict = verdictFor(score);
  return { score, verdict, parts, reasons: plainReasons(facts, parts) };
}

/** The 2-4 reasons for a score, in the bot's voice: fuller sentences, a confident analyst tone. */
export function plainReasons(facts: PairFacts, parts: SubScore[]): string[] {
  const byName = new Map(parts.map((p) => [p.name, p]));
  const reasons: string[] = [];
  const liq = byName.get('liquidity')!;
  const vol = byName.get('volume')!;
  const age = byName.get('age')!;
  const price = byName.get('price action')!;
  const bal = byName.get('trade balance')!;
  const fdv = byName.get('fdv vs liquidity')!;

  if (facts.liquidityUsd < 10_000) {
    reasons.push('Very little money in the pool — even a modest trade can push the price around hard.');
  } else if (liq.points < liq.max * 0.5) {
    reasons.push('The pool is thin, so there’s not much money actually backing the price.');
  }
  if (facts.pairAgeDays !== null && facts.pairAgeDays < 7) {
    reasons.push(
      `This pair is only ${facts.pairAgeDays} day${facts.pairAgeDays === 1 ? '' : 's'} old — brand new, with nothing proven yet. New pairs can look exciting and still go wrong fast.`,
    );
  }
  if (facts.volume24h < 1_000) {
    reasons.push('Almost nobody traded it in the last day — barely any interest, and barely any way out if you buy in.');
  } else if (vol.points < vol.max * 0.5) {
    reasons.push('Trading is quiet right now — few buyers, few sellers, and not much happening either way.');
  }
  if (facts.priceChange24h !== null && Math.abs(facts.priceChange24h) >= 50) {
    reasons.push(
      `The price moved ${facts.priceChange24h >= 0 ? '+' : ''}${Math.round(facts.priceChange24h)}% in a single day. That’s a wild swing, not a steady climb — expect more of the same.`,
    );
  } else if (price.points < price.max * 0.5) {
    reasons.push('The price has been moving fast lately, and tokens that move this quickly rarely settle down on their own.');
  }
  const totalTrades = facts.buys24h + facts.sells24h;
  if (totalTrades > 0) {
    const sellShare = facts.sells24h / totalTrades;
    if (sellShare >= 0.7) reasons.push('Far more people sold than bought in the last day — the crowd is heading for the exit.');
    else if (bal.points < bal.max * 0.5) reasons.push('Buying and selling are lopsided right now — one side is doing most of the work.');
  }
  if (facts.fdv !== null && facts.liquidityUsd > 0 && facts.fdv / facts.liquidityUsd >= 50) {
    reasons.push("The token's total value towers over the money actually backing it, so the price can be pushed around with very little effort.");
  } else if (fdv.points < fdv.max * 0.5) {
    reasons.push('Its total value runs high compared with the money sitting in the pool.');
  }
  if (reasons.length === 0) {
    reasons.push('The picture is healthy: decent liquidity, steady trading, and nothing in the data looks wild.');
    if (facts.pairAgeDays !== null && facts.pairAgeDays >= 30) {
      reasons.push(`The pair has been around ${facts.pairAgeDays} days now, and that kind of staying power counts for something.`);
    }
  }
  // Reasons are added in signal order (liquidity, age, volume, price, balance,
  // FDV), so the first four are the strongest ones.
  return reasons.slice(0, 4);
}
