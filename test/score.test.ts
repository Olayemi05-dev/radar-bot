// Unit tests for the scorer and the message formatter. Run with: node --test test/
// Fixtures use the same shapes Dexscreener returns (see test/smoke.ts for a
// live check against the real API).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isMintAddress, type PairFacts } from '../src/dexscreener.ts';
import { scoreToken, verdictFor } from '../src/score.ts';
import { checkMessage, tradesLine } from '../src/verdict.ts';

function facts(over: Partial<PairFacts> = {}): PairFacts {
  return {
    pairAddress: 'pair',
    dexId: 'raydium',
    url: 'https://dexscreener.com/solana/pair',
    tokenName: 'Test Token',
    tokenSymbol: 'TEST',
    priceUsd: 1.0,
    liquidityUsd: 1_000_000,
    volume24h: 500_000,
    priceChange24h: 2.5,
    buys24h: 500,
    sells24h: 450,
    fdv: 5_000_000,
    marketCap: 5_000_000,
    pairAgeDays: 120,
    ...over,
  };
}

describe('verdictFor', () => {
  it('draws the lines at 70 and 45', () => {
    assert.equal(verdictFor(100), 'solid');
    assert.equal(verdictFor(70), 'solid');
    assert.equal(verdictFor(69), 'careful');
    assert.equal(verdictFor(45), 'careful');
    assert.equal(verdictFor(44), 'risky');
    assert.equal(verdictFor(0), 'risky');
  });
});

describe('scoreToken', () => {
  it('scores a healthy, established token as solid', () => {
    const result = scoreToken(facts());
    assert.equal(result.verdict, 'solid');
    assert.ok(result.score >= 70, `expected >= 70, got ${result.score}`);
    assert.ok(result.reasons.length >= 1 && result.reasons.length <= 4);
  });

  it('scores a brand-new thin token as high risk', () => {
    const result = scoreToken(
      facts({
        liquidityUsd: 800,
        volume24h: 120,
        priceChange24h: 340,
        buys24h: 90,
        sells24h: 12,
        fdv: 9_000_000,
        pairAgeDays: 0,
      }),
    );
    assert.equal(result.verdict, 'risky');
    assert.ok(result.score < 45, `expected < 45, got ${result.score}`);
    assert.ok(result.reasons.some((r) => r.includes('brand new')));
    assert.ok(result.reasons.some((r) => r.includes('Very little money')));
  });

  it('scores a BONK-like mid token as careful or solid, never risky on thin data alone', () => {
    // Real BONK numbers from Dexscreener, 2026-12-10: liq ~$184k, vol ~$144k,
    // 24h -0.5%, buys 3363 vs sells 5843, FDV ~$167M, pair from Dec 2022.
    const result = scoreToken(
      facts({
        tokenName: 'Bonk',
        tokenSymbol: 'Bonk',
        liquidityUsd: 184_058,
        volume24h: 143_710,
        priceChange24h: -0.54,
        buys24h: 3363,
        sells24h: 5843,
        fdv: 167_353_048,
        marketCap: 167_353_048,
        pairAgeDays: 1072,
      }),
    );
    assert.ok(result.score >= 45, `expected >= 45, got ${result.score}`);
    assert.ok(result.parts.find((p) => p.name === 'age')!.points > 10, 'old pair should earn age points');
  });

  it('treats missing FDV and age as neutral, not as a pass or a fail', () => {
    const withData = scoreToken(facts({ fdv: 5_000_000, pairAgeDays: 120 }));
    const withoutData = scoreToken(facts({ fdv: null, pairAgeDays: null }));
    assert.ok(withoutData.score < withData.score, 'missing data should cost points, not gain them');
    assert.ok(withoutData.score > 0);
  });

  it('penalises heavy selling', () => {
    const balanced = scoreToken(facts({ buys24h: 500, sells24h: 500 }));
    const dumping = scoreToken(facts({ buys24h: 50, sells24h: 950 }));
    assert.ok(dumping.score < balanced.score);
    assert.ok(dumping.reasons.some((r) => r.includes('sold than bought')));
  });

  it('penalises a huge FDV on a thin pool', () => {
    const sane = scoreToken(facts({ fdv: 2_000_000, liquidityUsd: 1_000_000 }));
    const thin = scoreToken(facts({ fdv: 200_000_000, liquidityUsd: 1_000_000 }));
    assert.ok(thin.score < sane.score);
  });

  it('returns a breakdown that adds up to the score', () => {
    const result = scoreToken(facts());
    const sum = result.parts.reduce((s, p) => s + p.points, 0);
    assert.equal(Math.round(sum), result.score);
    assert.equal(result.parts.length, 6);
  });
});

describe('isMintAddress', () => {
  it('accepts real Solana mint addresses', () => {
    assert.equal(isMintAddress('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'), true);
    assert.equal(isMintAddress('So11111111111111111111111111111111111111112'), true);
  });
  it('rejects junk', () => {
    assert.equal(isMintAddress(''), false);
    assert.equal(isMintAddress('not an address'), false);
    assert.equal(isMintAddress('0x1234'), false);
    assert.equal(isMintAddress('DezXAZ8z7PnrnRJjz3wXB'), false); // far too short
  });
});

describe('checkMessage', () => {
  it('says the verdict in plain words with the key numbers', () => {
    const f = facts();
    const text = checkMessage(f, scoreToken(f));
    assert.ok(text.includes('Looks solid'));
    assert.ok(text.includes('My score:'));
    assert.ok(text.includes('nothing here gives me a serious reason to worry'));
    assert.ok(text.includes('Why I say that:'));
    assert.ok(text.includes('The picture is healthy'));
    assert.ok(text.includes('The numbers behind the score:'));
    assert.ok(text.includes('Liquidity:'));
    assert.ok(text.includes('24h volume:'));
    assert.ok(text.includes('Pair age:'));
    assert.ok(text.includes('Trades in the last 24h:'));
    assert.ok(text.includes('dexscreener.com'));
    assert.ok(text.includes('not financial advice'));
    assert.ok(text.length <= 4096);
  });

  it('says high risk for the risky fixture', () => {
    const f = facts({ liquidityUsd: 800, volume24h: 120, priceChange24h: 340, pairAgeDays: 0 });
    const text = checkMessage(f, scoreToken(f));
    assert.ok(text.includes('High risk'));
    assert.ok(text.includes('tread very carefully'));
  });
});

describe('tradesLine', () => {
  it('says more people buying when buys dominate', () => {
    const line = tradesLine(facts({ buys24h: 1240, sells24h: 890 }));
    assert.ok(line.includes('1,240 buys vs 890 sells'));
    assert.ok(line.includes('more people buying than selling'));
    assert.ok(line.includes('backing them up'));
  });

  it('warns plainly when sells dominate', () => {
    const line = tradesLine(facts({ buys24h: 890, sells24h: 1240 }));
    assert.ok(line.includes('890 buys vs 1,240 sells'));
    assert.ok(line.includes('more people selling than buying'));
    assert.ok(line.includes('worth a careful look'));
    assert.ok(line.includes('before you put any money in'));
  });

  it('says roughly even when buys and sells are close', () => {
    const line = tradesLine(facts({ buys24h: 500, sells24h: 450 }));
    assert.ok(line.includes('500 buys vs 450 sells'));
    assert.ok(line.includes('roughly even'));
    assert.ok(line.includes("hasn't really picked a side"));
  });

  it('says no trades when Dexscreener sees none', () => {
    const line = tradesLine(facts({ buys24h: 0, sells24h: 0 }));
    assert.ok(line.includes('none that Dexscreener can see'));
    assert.ok(line.includes('quiet to the point of silence'));
  });

  it('appears in every check reply', () => {
    for (const over of [
      { buys24h: 1240, sells24h: 890 },
      { buys24h: 100, sells24h: 900 },
      { buys24h: 0, sells24h: 0 },
    ]) {
      const f = facts(over);
      assert.ok(checkMessage(f, scoreToken(f)).includes('Trades in the last 24h:'));
    }
  });
});
