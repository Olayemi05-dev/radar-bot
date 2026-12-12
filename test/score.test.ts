// Unit tests for the scorer and the message formatter. Run with: node --test test/
// Fixtures use the same shapes Dexscreener returns (see test/smoke.ts for a
// live check against the real API).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DexscreenerClient, DexscreenerError, isMintAddress, pairFacts, parseDexscreenerUrl, pickPair, type DexPair, type PairFacts } from '../src/dexscreener.ts';
import { handleUpdate, checkToken, extractInput, noteCheck, pollWatchlistsOnce } from '../src/handler.ts';
import { JupiterClient, parseJupiterPrice, parseJupiterTokenInfo, type JupiterTokenInfo } from '../src/jupiter.ts';
import { LaunchesClient, LaunchesError, parseLatestProfiles } from '../src/launches.ts';
import { RugCheckClient, lpLockedFor, parseRugCheckReport, type RugCheckFacts } from '../src/rugcheck.ts';
import { scoreToken, verdictFor } from '../src/score.ts';
import { readStats, recordCheck } from '../src/stats.ts';
import { TelegramClient, TelegramError } from '../src/telegram.ts';
import { WatchlistStore, alertReasons, MAX_WATCHED_PER_CHAT } from '../src/watchlists.ts';
import {
  CHECKING_TEXT,
  LAUNCHES_ERROR_TEXT,
  NEW_CHECKING_TEXT,
  WATCHLIST_EMPTY_TEXT,
  WATCH_NOT_ON_LIST_TEXT,
  WATCH_USAGE_TEXT,
  checkMessage,
  fallbackMessage,
  launchesMessage,
  nonSolanaMessage,
  notFoundMessage,
  safetyLines,
  socialsLines,
  SUPPORT_LINE,
  SUPPORT_LINK,
  SUPPORT_TEXT,
  tradesLine,
  watchAddedMessage,
  watchAlertMessage,
  watchAlreadyMessage,
  watchFullMessage,
  watchRemovedMessage,
  watchlistMessage,
  type FallbackExtras,
  type LaunchEntry,
  type SafetyExtras,
} from '../src/verdict.ts';

function facts(over: Partial<PairFacts> = {}): PairFacts {
  return {
    pairAddress: 'pair',
    dexId: 'raydium',
    url: 'https://dexscreener.com/solana/pair',
    tokenName: 'Test Token',
    tokenSymbol: 'TEST',
    tokenMint: 'TestMintAddress11111111111111111111111111',
    quoteSymbol: 'SOL',
    quoteMint: 'So11111111111111111111111111111111111111112',
    priceUsd: 1.0,
    liquidityUsd: 1_000_000,
    volume24h: 500_000,
    volume6h: 120_000,
    volume1h: 25_000,
    volume5m: 1_200,
    priceChange24h: 2.5,
    priceChange6h: 1.1,
    priceChange1h: -0.4,
    buys24h: 500,
    sells24h: 450,
    fdv: 5_000_000,
    marketCap: 5_000_000,
    pairAgeDays: 120,
    pairCreatedAtMs: Date.UTC(2026, 7, 12),
    websiteUrl: 'https://example.com',
    twitterUrl: 'https://x.com/testtoken',
    ...over,
  };
}

function dexPair(over: Partial<DexPair> = {}): DexPair {
  return {
    chainId: 'solana',
    dexId: 'raydium',
    url: 'https://dexscreener.com/solana/pair',
    pairAddress: 'PairAddress11111111111111111111111111',
    baseToken: { address: 'MintAddress111111111111111111111111111', name: 'Test Token', symbol: 'TEST' },
    quoteToken: { address: 'So11111111111111111111111111111111111111112', name: 'Wrapped SOL', symbol: 'SOL' },
    priceUsd: '1.0',
    txns: { h24: { buys: 500, sells: 450 } },
    volume: { h24: 500_000, h6: 120_000, h1: 25_000, m5: 1_200 },
    priceChange: { h24: 2.5, h6: 1.1, h1: -0.4 },
    liquidity: { usd: 1_000_000 },
    fdv: 5_000_000,
    marketCap: 5_000_000,
    pairCreatedAt: Date.UTC(2026, 7, 12),
    info: {
      websites: [{ url: 'https://example.com', label: 'Website' }],
      socials: [{ type: 'twitter', url: 'https://x.com/testtoken' }],
    },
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
    assert.ok(text.includes('Volume — 24h: $500,000 · 6h: $120,000 · 1h: $25,000 · 5m: $1,200'));
    assert.ok(text.includes('Price change — 24h: +2.5% · 6h: +1.1% · 1h: -0.4%'));
    assert.ok(text.includes('Token age: 120 days (created 12 Aug 2026)'));
    assert.ok(text.includes('Trades in the last 24h:'));
    assert.ok(text.includes('X (Twitter): https://x.com/testtoken'));
    assert.ok(text.includes('Website: https://example.com'));
    assert.ok(text.includes('dexscreener.com'));
    assert.ok(text.includes('not financial advice'));
    assert.ok(text.length <= 4096);
  });

  it('shows a dash for volume and price windows Dexscreener omits, and says so for socials', () => {
    const f = facts({
      volume6h: null,
      volume1h: null,
      volume5m: null,
      priceChange6h: null,
      priceChange1h: null,
      twitterUrl: null,
      websiteUrl: null,
    });
    const text = checkMessage(f, scoreToken(f));
    assert.ok(text.includes('Volume — 24h: $500,000 · 6h: — · 1h: — · 5m: —'));
    assert.ok(text.includes('Price change — 24h: +2.5% · 6h: — · 1h: —'));
    assert.ok(text.includes('X (Twitter): no link listed on Dexscreener'));
    assert.ok(!text.includes('Website:'));
  });

  it('says token age unknown when Dexscreener omits the creation date', () => {
    const f = facts({ pairAgeDays: null, pairCreatedAtMs: null });
    const text = checkMessage(f, scoreToken(f));
    assert.ok(text.includes('Token age: unknown'));
  });

  it('says high risk for the risky fixture', () => {
    const f = facts({ liquidityUsd: 800, volume24h: 120, priceChange24h: 340, pairAgeDays: 0 });
    const text = checkMessage(f, scoreToken(f));
    assert.ok(text.includes('High risk'));
    assert.ok(text.includes('tread very carefully'));
  });
});

describe('socialsLines', () => {
  it('links X and the website when Dexscreener lists them', () => {
    const lines = socialsLines(facts());
    assert.deepEqual(lines, ['🐦 X (Twitter): https://x.com/testtoken', '🌐 Website: https://example.com']);
  });
  it('says plainly when no X link is listed', () => {
    const lines = socialsLines(facts({ twitterUrl: null, websiteUrl: null }));
    assert.equal(lines.length, 1);
    assert.ok(lines[0]!.includes('no link listed on Dexscreener'));
  });
});

describe('notFoundMessage and nonSolanaMessage', () => {
  it('tells the user what inputs the bot accepts', () => {
    const text = notFoundMessage('SomeAddress11111111111111111111111111');
    assert.ok(text.includes('mint address'));
    assert.ok(text.includes('pair address'));
    assert.ok(text.includes('Dexscreener link'));
  });
  it('says plainly when a link is for another chain', () => {
    const text = nonSolanaMessage('pulsechain');
    assert.ok(text.includes('on pulsechain'));
    assert.ok(text.includes('only check Solana'));
  });
});

describe('parseDexscreenerUrl', () => {
  it('parses a Solana pair link', () => {
    assert.deepEqual(parseDexscreenerUrl('https://dexscreener.com/solana/HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo'), {
      chain: 'solana',
      address: 'HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo',
    });
  });
  it('tolerates http, a trailing slash and a query string', () => {
    assert.deepEqual(
      parseDexscreenerUrl('http://dexscreener.com/solana/DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263/?foo=bar'),
      { chain: 'solana', address: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' },
    );
  });
  it('parses other chains instead of rejecting them', () => {
    assert.deepEqual(
      parseDexscreenerUrl('https://dexscreener.com/pulsechain/0x4dBF475509AcBecB7BE2236241205800EcF3692F'),
      { chain: 'pulsechain', address: '0x4dBF475509AcBecB7BE2236241205800EcF3692F' },
    );
  });
  it('rejects non-Dexscreener text', () => {
    assert.equal(parseDexscreenerUrl('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'), null);
    assert.equal(parseDexscreenerUrl('https://example.com/solana/abc'), null);
    assert.equal(parseDexscreenerUrl('https://dexscreener.com/solana/too-short'), null);
    assert.equal(parseDexscreenerUrl(''), null);
  });
});

describe('pairFacts socials', () => {
  it('pulls the X link and first website from info', () => {
    const f = pairFacts(dexPair());
    assert.equal(f.twitterUrl, 'https://x.com/testtoken');
    assert.equal(f.websiteUrl, 'https://example.com');
    assert.equal(f.tokenMint, 'MintAddress111111111111111111111111111');
    assert.equal(f.volume6h, 120_000);
    assert.equal(f.volume1h, 25_000);
    assert.equal(f.volume5m, 1_200);
    assert.equal(f.priceChange6h, 1.1);
    assert.equal(f.priceChange1h, -0.4);
    assert.equal(f.pairCreatedAtMs, Date.UTC(2026, 7, 12));
  });
  it('matches a twitter.com URL even when the type is not twitter', () => {
    const f = pairFacts(dexPair({ info: { websites: [], socials: [{ type: 'other', url: 'https://twitter.com/someone' }] } }));
    assert.equal(f.twitterUrl, 'https://twitter.com/someone');
  });
  it('returns nulls when info is missing entirely', () => {
    const pair = dexPair();
    delete (pair as Partial<DexPair>).info;
    const f = pairFacts(pair);
    assert.equal(f.twitterUrl, null);
    assert.equal(f.websiteUrl, null);
  });
  it('treats absent volume and price windows as null, never invented', () => {
    const pair = dexPair();
    delete (pair as Partial<DexPair>).volume;
    delete (pair as Partial<DexPair>).priceChange;
    const f = pairFacts(pair);
    assert.equal(f.volume24h, 0);
    assert.equal(f.volume6h, null);
    assert.equal(f.priceChange24h, null);
  });
});

describe('bestSolanaPair pair-address fallback', () => {
  const pairAddress = 'HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo';
  const mint = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump';

  function fakeFetch(routes: Record<string, unknown>): typeof fetch {
    return (async (url: string) => {
      const body = routes[url];
      if (body === undefined) throw new Error(`unexpected fetch: ${url}`);
      return { ok: true, json: async () => body } as Response;
    }) as typeof fetch;
  }

  it('resolves a pair address to its base token when the mint lookup finds nothing', async () => {
    const pair = dexPair({
      pairAddress,
      baseToken: { address: mint, name: 'TwoStrangers', symbol: 'TWO' },
      dexId: 'pumpswap',
    });
    const fetchImpl = fakeFetch({
      [`https://api.dexscreener.com/latest/dex/tokens/${pairAddress}`]: { schemaVersion: '1.0.0', pairs: null },
      [`https://api.dexscreener.com/latest/dex/pairs/solana/${pairAddress}`]: { schemaVersion: '1.0.0', pairs: [pair] },
    });
    const dex = new DexscreenerClient(fetchImpl);
    const facts = await dex.bestSolanaPair(pairAddress);
    assert.ok(facts !== null);
    assert.equal(facts!.tokenMint, mint);
    assert.equal(facts!.tokenSymbol, 'TWO');
    assert.equal(facts!.dexId, 'pumpswap');
  });

  it('still takes the mint path first and never calls the pair endpoint', async () => {
    const pair = dexPair();
    let calls = 0;
    const fetchImpl = (async (url: string) => {
      calls += 1;
      assert.ok(url.includes('/latest/dex/tokens/'), `expected tokens endpoint, got ${url}`);
      return { ok: true, json: async () => ({ schemaVersion: '1.0.0', pairs: [pair] }) } as Response;
    }) as typeof fetch;
    const dex = new DexscreenerClient(fetchImpl);
    const facts = await dex.bestSolanaPair('MintAddress111111111111111111111111111');
    assert.ok(facts !== null);
    assert.equal(calls, 1);
  });

  it('returns null when the address is neither a mint nor a pair', async () => {
    const fetchImpl = fakeFetch({
      'https://api.dexscreener.com/latest/dex/tokens/UnknownAddress11111111111111111111': {
        schemaVersion: '1.0.0',
        pairs: null,
      },
      'https://api.dexscreener.com/latest/dex/pairs/solana/UnknownAddress11111111111111111111': {
        schemaVersion: '1.0.0',
        pairs: [],
      },
    });
    const dex = new DexscreenerClient(fetchImpl);
    assert.equal(await dex.bestSolanaPair('UnknownAddress11111111111111111111'), null);
  });
});

describe('DexscreenerClient retry', () => {
  const mint = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

  it('retries once after a network failure and then answers', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) throw new Error('fetch failed');
      return {
        ok: true,
        json: async () => ({ schemaVersion: '1.0.0', pairs: [dexPair()] }),
      } as Response;
    }) as typeof fetch;
    const dex = new DexscreenerClient(fetchImpl, 10_000, 10);
    const facts = await dex.bestSolanaPair(mint);
    assert.ok(facts !== null);
    assert.equal(calls, 2);
  });

  it('gives up after the retry when the network stays down', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      throw new Error('fetch failed');
    }) as typeof fetch;
    const dex = new DexscreenerClient(fetchImpl, 10_000, 10);
    await assert.rejects(
      dex.bestSolanaPair(mint),
      (err: unknown) => err instanceof DexscreenerError && /could not reach Dexscreener/.test(err.message),
    );
    assert.equal(calls, 2);
  });

  it('does not retry an HTTP error answer', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return { ok: false, status: 500, json: async () => ({}) } as Response;
    }) as typeof fetch;
    const dex = new DexscreenerClient(fetchImpl, 10_000, 10);
    await assert.rejects(
      dex.bestSolanaPair(mint),
      (err: unknown) => err instanceof DexscreenerError && /answered 500/.test(err.message),
    );
    assert.equal(calls, 1);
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

describe('check counter', () => {
  // Every test uses its own temp file — the real stats.json is never touched.
  function tmpStatsPath(): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'radar-bot-stats-'));
    return { dir, path: join(dir, 'stats.json') };
  }

  it('starts at zero when no stats file exists', () => {
    const { dir, path } = tmpStatsPath();
    try {
      assert.deepEqual(readStats(path), { checks: 0, lastCheckAt: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('increments and survives a read-back, like a bot restart', () => {
    const { dir, path } = tmpStatsPath();
    try {
      const first = recordCheck(path);
      assert.equal(first.checks, 1);
      assert.match(first.lastCheckAt ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
      const second = recordCheck(path);
      assert.equal(second.checks, 2);
      // A fresh read — what a restarted bot would see — keeps the total.
      assert.deepEqual(readStats(path), second);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to zero for a corrupt stats file', () => {
    const { dir, path } = tmpStatsPath();
    try {
      writeFileSync(path, 'not json at all', 'utf-8');
      assert.deepEqual(readStats(path), { checks: 0, lastCheckAt: null });
      // Recording over the corrupt file recovers cleanly at 1.
      assert.equal(recordCheck(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stores only the count and the time — nothing about who or what was checked', () => {
    const { dir, path } = tmpStatsPath();
    try {
      recordCheck(path);
      const raw = readFileSync(path, 'utf-8');
      const keys = Object.keys(JSON.parse(raw) as Record<string, unknown>).sort();
      assert.deepEqual(keys, ['checks', 'lastCheckAt']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('client-side timeouts', () => {
  // A fetch that hangs until its AbortSignal fires — what a stalled
  // connection looks like to the client.
  function hangingFetch(): typeof fetch {
    return (async (_url: string, opts?: { signal?: AbortSignal }) => {
      await new Promise<void>((_resolve, reject) => {
        const signal = opts?.signal;
        if (signal === undefined) return; // never resolves
        const abort = (): void => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      });
      throw new Error('unreachable');
    }) as typeof fetch;
  }

  it('aborts a Dexscreener fetch that hangs past the timeout', async () => {
    const dex = new DexscreenerClient(hangingFetch(), 50, 10);
    const started = Date.now();
    await assert.rejects(
      dex.bestSolanaPair('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'),
      (err: unknown) => err instanceof DexscreenerError && /did not answer within/.test(err.message),
    );
    assert.ok(Date.now() - started < 2000, 'should abort quickly, not hang forever');
  });

  it('aborts a getUpdates long poll that hangs past its timeout', async () => {
    const tg = new TelegramClient('token', hangingFetch(), { getUpdatesMs: 50 });
    const started = Date.now();
    await assert.rejects(
      tg.getUpdates(0, 30),
      (err: unknown) => err instanceof TelegramError && /did not answer getUpdates within/.test(err.message),
    );
    assert.ok(Date.now() - started < 2000, 'should abort quickly, not hang forever');
  });

  it('aborts a sendMessage that hangs past its timeout', async () => {
    const tg = new TelegramClient('token', hangingFetch(), { callMs: 50 });
    const started = Date.now();
    await assert.rejects(
      tg.sendMessage(7, 'hello'),
      (err: unknown) => err instanceof TelegramError && /did not answer sendMessage within/.test(err.message),
    );
    assert.ok(Date.now() - started < 2000, 'should abort quickly, not hang forever');
  });
});

describe('instant checking note', () => {
  // Every test uses its own temp stats file — the real stats.json is never touched.
  function tmpStatsPath(): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'radar-bot-ack-'));
    return { dir, path: join(dir, 'stats.json') };
  }

  function fakeTelegram(): { sent: { chatId: number; text: string }[]; client: TelegramClient } {
    const sent: { chatId: number; text: string }[] = [];
    const client = {
      sendMessage: async (chatId: number, text: string) => {
        sent.push({ chatId, text });
      },
    } as unknown as TelegramClient;
    return { sent, client };
  }

  function fakeDex(result: PairFacts | null, delayMs = 0): DexscreenerClient {
    return {
      solanaPairs: async () => {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return result === null ? null : [result];
      },
      bestSolanaPair: async () => {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return result;
      },
    } as unknown as DexscreenerClient;
  }

  function fakeRug(report: RugCheckFacts | null, err?: Error): RugCheckClient {
    return {
      getReport: async () => {
        if (err !== undefined) throw err;
        return report;
      },
    } as unknown as RugCheckClient;
  }

  function fakeJup(price: number | null, err?: Error, info?: JupiterTokenInfo | null): JupiterClient {
    return {
      getPrice: async () => {
        if (err !== undefined) throw err;
        return price;
      },
      getTokenInfo: async () => {
        if (err !== undefined) throw err;
        if (info !== undefined) return info;
        return price === null
          ? null
          : { price, liquidity: null, createdAtMs: null, launchpad: null };
      },
    } as unknown as JupiterClient;
  }

  // A clean RugCheck report (TWO, live numbers 2026-12-10) and a clean
  // Jupiter price, for the handler tests that need both sources present.
  const cleanRug = (over: Partial<RugCheckFacts> = {}): RugCheckFacts => ({
    mint: 'TestMintAddress11111111111111111111111111',
    riskScore: 1,
    risks: [],
    mintAuthorityLive: false,
    freezeAuthorityLive: false,
    topHolderPct: 4.2,
    holders: 17341,
    markets: [{ pairAddress: 'pair', lpLockedPct: 99.99 }],
    ...over,
  });

  function update(text: string, updateId = 1): Parameters<typeof handleUpdate>[0] {
    return { update_id: updateId, message: { message_id: 1, chat: { id: 7, type: 'private' }, text } };
  }

  it('sends the checking note before the verdict for a pasted mint', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'),
        client,
        fakeDex(facts()),
        path,
        fakeRug(cleanRug()),
        fakeJup(1.0),
      );
      assert.equal(sent.length, 2);
      assert.equal(sent[0]!.text, CHECKING_TEXT);
      assert.ok(sent[1]!.text.includes('My score:'));
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends the checking note before the not-found reply too', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'),
        client,
        fakeDex(null),
        path,
        // Neither source knows this token: RugCheck has no report and
        // Jupiter lists no price, so the not-found reply is the answer.
        fakeRug(null),
        fakeJup(null),
      );
      assert.equal(sent.length, 2);
      assert.equal(sent[0]!.text, CHECKING_TEXT);
      assert.ok(sent[1]!.text.includes("couldn't find"));
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not send the checking note for /start', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update('/start'), client, fakeDex(facts()), path);
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes("I'm Radar Bot"));
      assert.equal(readStats(path).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not send the checking note for a non-Solana link', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('https://dexscreener.com/pulsechain/0x4dBF475509AcBecB7BE2236241205800EcF3692F'),
        client,
        fakeDex(facts()),
        path,
      );
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('only check Solana'));
      assert.equal(readStats(path).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('logs how long the check took', async () => {
    const { dir, path } = tmpStatsPath();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.join(' '));
    };
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'),
        client,
        fakeDex(facts(), 60),
        path,
        fakeRug(cleanRug()),
        fakeJup(1.0),
      );
      assert.equal(sent.length, 2);
      assert.ok(
        lines.some((line) => /check #1 done in \d+\.\ds/.test(line)),
        `expected a timing log, got: ${lines.join(' | ')}`,
      );
    } finally {
      console.log = originalLog;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('noteCheck logs the count and the elapsed time', () => {
    const { dir, path } = tmpStatsPath();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.join(' '));
    };
    try {
      noteCheck(1800, path);
      assert.ok(lines.some((line) => line === 'radar-bot: check #1 done in 1.8s'), `got: ${lines.join(' | ')}`);
    } finally {
      console.log = originalLog;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks a CA pasted with words before it', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('check this CA: DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'),
        client,
        fakeDex(facts()),
        path,
        fakeRug(cleanRug()),
        fakeJup(1.0),
      );
      assert.equal(sent.length, 2);
      assert.equal(sent[0]!.text, CHECKING_TEXT);
      assert.ok(sent[1]!.text.includes('My score:'));
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks a CA pasted with words after it', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 please check this one'),
        client,
        fakeDex(facts()),
        path,
        fakeRug(cleanRug()),
        fakeJup(1.0),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('My score:'));
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks a CA on its own line among other lines', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('hey, what do you think of this one?\nDezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263\nlooks interesting'),
        client,
        fakeDex(facts()),
        path,
        fakeRug(cleanRug()),
        fakeJup(1.0),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('My score:'));
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks a CA given after /check with words around it', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('/check check this CA: DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'),
        client,
        fakeDex(facts()),
        path,
        fakeRug(cleanRug()),
        fakeJup(1.0),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('My score:'));
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks a Dexscreener URL inside a sentence', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('have a look at this one https://dexscreener.com/solana/PairAddress11111111111111111111111111 please'),
        client,
        fakeDex(facts()),
        path,
        fakeRug(cleanRug()),
        fakeJup(1.0),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('My score:'));
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('answers an EVM-style address with the other-chain reply, not the hint', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('0x1234567890abcdef1234567890abcdef12345678'),
        client,
        fakeDex(facts()),
        path,
      );
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('another chain'));
      assert.ok(sent[0]!.text.includes('only check Solana'));
      assert.equal(readStats(path).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('answers an EVM address with words around it the same way', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('check this one please 0x1234567890abcdef1234567890abcdef12345678'),
        client,
        fakeDex(facts()),
        path,
      );
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('another chain'));
      assert.equal(readStats(path).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('answers a non-Solana Dexscreener URL inside a sentence with the Solana-only reply', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('what about this https://dexscreener.com/pulsechain/0x4dBF475509AcBecB7BE2236241205800EcF3692F ?'),
        client,
        fakeDex(facts()),
        path,
      );
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('only check Solana'));
      assert.equal(readStats(path).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still gives the hint for plain text with no address in it', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update('hello there, how are you doing today?'), client, fakeDex(facts()), path);
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes("Send me a Solana mint address"));
      assert.equal(readStats(path).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('extractInput', () => {
  const twoMint = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump';
  const bonkMint = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  const evm = '0x1234567890abcdef1234567890abcdef12345678';

  it('finds a bare mint', () => {
    assert.deepEqual(extractInput(twoMint), { kind: 'solana', address: twoMint });
  });

  it('finds a mint with words before it', () => {
    assert.deepEqual(extractInput(`check this CA: ${twoMint}`), { kind: 'solana', address: twoMint });
  });

  it('finds a mint with words after it', () => {
    assert.deepEqual(extractInput(`${twoMint} please check this one`), { kind: 'solana', address: twoMint });
  });

  it('finds a mint on its own line among other lines', () => {
    assert.deepEqual(extractInput(`hey, what do you think?\n${twoMint}\nlooks interesting`), {
      kind: 'solana',
      address: twoMint,
    });
  });

  it('finds an EVM address, bare or with words around it', () => {
    assert.deepEqual(extractInput(evm), { kind: 'evm', address: evm });
    assert.deepEqual(extractInput(`check this one ${evm} please`), { kind: 'evm', address: evm });
  });

  it('finds a Dexscreener URL inside a sentence', () => {
    assert.deepEqual(extractInput('have a look https://dexscreener.com/solana/PairAddress11111111111111111111111111 please'), {
      kind: 'link',
      chain: 'solana',
      address: 'PairAddress11111111111111111111111111',
    });
  });

  it('finds a non-Solana Dexscreener URL inside a sentence, with its chain', () => {
    assert.deepEqual(extractInput('what about https://dexscreener.com/pulsechain/0x4dBF475509AcBecB7BE2236241205800EcF3692F ?'), {
      kind: 'link',
      chain: 'pulsechain',
      address: '0x4dBF475509AcBecB7BE2236241205800EcF3692F',
    });
  });

  it('takes the first candidate when several appear', () => {
    assert.deepEqual(extractInput(`${twoMint} and also ${bonkMint}`), { kind: 'solana', address: twoMint });
    assert.deepEqual(extractInput(`${evm} then ${twoMint}`), { kind: 'evm', address: evm });
  });

  it('strips punctuation left around a pasted address', () => {
    assert.deepEqual(extractInput(`${twoMint}.`), { kind: 'solana', address: twoMint });
    assert.deepEqual(extractInput(`(check ${twoMint})`), { kind: 'solana', address: twoMint });
    assert.deepEqual(extractInput('see https://dexscreener.com/solana/PairAddress11111111111111111111111111.'), {
      kind: 'link',
      chain: 'solana',
      address: 'PairAddress11111111111111111111111111',
    });
  });

  it('returns null for plain text with no address in it', () => {
    assert.equal(extractInput('hello there, how are you doing today?'), null);
    assert.equal(extractInput(''), null);
  });
});

describe('parseRugCheckReport', () => {
  // Real replies, live 2026-12-10. TWO (the token Omosowone showed us) and
  // BONK. The top-level lpLockedPct came back null for both while the
  // pair's own market reported a real number.
  const twoReport = {
    score: 1,
    score_normalised: 1,
    risks: [],
    mintAuthority: null,
    freezeAuthority: null,
    topHolders: [
      { address: 'Holder11111111111111111111111111111111', pct: 4.2 },
      { address: 'Holder22222222222222222222222222222222', pct: 3.1 },
    ],
    totalHolders: 17341,
    lpLockedPct: null,
    markets: [
      {
        pubkey: 'HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo',
        marketType: 'pumpswap',
        lp: { lpLockedPct: 99.99, lpLockedUSD: 118181 },
      },
    ],
  };
  const bonkReport = {
    score: 101,
    score_normalised: 7,
    risks: [{ name: 'Mutable metadata', level: 'warn', description: 'Metadata is mutable', score: 100, value: '' }],
    mintAuthority: null,
    freezeAuthority: null,
    topHolders: [{ address: 'Holder11111111111111111111111111111111', pct: 10.6 }],
    totalHolders: 2130422,
    lpLockedPct: null,
    markets: [],
  };

  it('reads the TWO report: risk 1, authorities gone, top holder 4.2%', () => {
    const f = parseRugCheckReport(twoReport, '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump');
    assert.equal(f.riskScore, 1);
    assert.deepEqual(f.risks, []);
    assert.equal(f.mintAuthorityLive, false);
    assert.equal(f.freezeAuthorityLive, false);
    assert.equal(f.topHolderPct, 4.2);
    assert.equal(f.holders, 17341);
    assert.equal(f.markets.length, 1);
  });

  it('reads the BONK report: risk 7, one warning, top holder 10.6%', () => {
    const f = parseRugCheckReport(bonkReport, 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263');
    assert.equal(f.riskScore, 7);
    assert.deepEqual(f.risks, [{ name: 'Mutable metadata', level: 'warn' }]);
    assert.equal(f.mintAuthorityLive, false);
    assert.equal(f.freezeAuthorityLive, false);
    assert.equal(f.topHolderPct, 10.6);
    assert.equal(f.holders, 2130422);
  });

  it('reads LP-locked from the checked pair market, not the null top level', () => {
    const f = parseRugCheckReport(twoReport, '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump');
    assert.equal(lpLockedFor(f, 'HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo'), 99.99);
  });

  it('says LP-locked is unknown for a market that is not the checked pair', () => {
    const f = parseRugCheckReport(twoReport, '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump');
    // The other pair's number must never stand in for this pair's.
    assert.equal(lpLockedFor(f, 'SomeOtherPair11111111111111111111111111'), null);
  });

  it('treats a live mint authority as live, and a missing field as unknown', () => {
    const live = parseRugCheckReport({ ...twoReport, mintAuthority: 'Auth11111111111111111111111111111111' }, 'mint');
    assert.equal(live.mintAuthorityLive, true);
    const missing = parseRugCheckReport({ score_normalised: 5 }, 'mint');
    assert.equal(missing.mintAuthorityLive, null);
    assert.equal(missing.freezeAuthorityLive, null);
    assert.equal(missing.riskScore, 5);
    assert.equal(missing.topHolderPct, null);
    assert.equal(missing.holders, null);
    assert.deepEqual(missing.markets, []);
  });

  it('returns nulls, never invented numbers, for a non-object reply', () => {
    const f = parseRugCheckReport(null, 'mint');
    assert.equal(f.riskScore, null);
    assert.deepEqual(f.risks, []);
    assert.equal(f.topHolderPct, null);
  });
});

describe('RugCheckClient', () => {
  const mint = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump';
  const url = `https://api.rugcheck.xyz/v1/tokens/${mint}/report`;

  function fakeFetch(status: number, body: unknown): typeof fetch {
    return (async () => {
      return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
    }) as typeof fetch;
  }

  it('returns null on 404 — a token RugCheck has never seen', async () => {
    const client = new RugCheckClient(fakeFetch(404, { error: 'not found' }));
    assert.equal(await client.getReport(mint), null);
  });

  it('throws on a 429 instead of pretending the token is safe', async () => {
    const client = new RugCheckClient(fakeFetch(429, { error: 'rate limited' }));
    await assert.rejects(client.getReport(mint), (err: unknown) => err instanceof Error && /429/.test(err.message));
  });

  it('parses a live-shaped report', async () => {
    const client = new RugCheckClient(
      fakeFetch(200, { score: 1, score_normalised: 1, risks: [], mintAuthority: null, freezeAuthority: null, topHolders: [{ pct: 4.2 }], totalHolders: 17341, markets: [] }),
    );
    const facts = await client.getReport(mint);
    assert.ok(facts !== null);
    assert.equal(facts!.riskScore, 1);
    assert.equal(facts!.topHolderPct, 4.2);
  });

  it('aborts a fetch that hangs past the timeout', async () => {
    const hanging = (async (_url: string, opts?: { signal?: AbortSignal }) => {
      await new Promise<void>((_resolve, reject) => {
        const signal = opts?.signal;
        if (signal === undefined) return;
        const abort = (): void => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      });
      throw new Error('unreachable');
    }) as typeof fetch;
    const client = new RugCheckClient(hanging, 50);
    const started = Date.now();
    await assert.rejects(
      client.getReport(mint),
      (err: unknown) => err instanceof Error && /did not answer within/.test(err.message),
    );
    assert.ok(Date.now() - started < 2000, 'should abort quickly, not hang forever');
  });
});

describe('parseJupiterPrice', () => {
  const bonk = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  // The live v3 shape: a flat map keyed by mint, each entry carrying usdPrice.
  const reply = {
    [bonk]: { usdPrice: 0.000001857, priceChange24h: -2.24 },
    '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump': { usdPrice: 0.00141, priceChange24h: 108.4 },
  };

  it('reads the price from the live v3 shape', () => {
    assert.equal(parseJupiterPrice(reply, bonk), 0.000001857);
    assert.equal(parseJupiterPrice(reply, '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump'), 0.00141);
  });

  it('tolerates a data wrapper and a price field', () => {
    assert.equal(parseJupiterPrice({ data: { [bonk]: { price: 0.00141 } } }, bonk), 0.00141);
  });

  it('returns null when Jupiter lists no price for the mint', () => {
    assert.equal(parseJupiterPrice(reply, 'UnknownMint111111111111111111111111111'), null);
    assert.equal(parseJupiterPrice({ data: {} }, bonk), null);
    assert.equal(parseJupiterPrice({}, bonk), null);
  });

  it('returns null for a non-number or non-positive price', () => {
    assert.equal(parseJupiterPrice({ [bonk]: { usdPrice: 'cheap' } }, bonk), null);
    assert.equal(parseJupiterPrice({ [bonk]: { usdPrice: 0 } }, bonk), null);
  });
});

describe('JupiterClient', () => {
  const mint = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

  it('throws on a 429 instead of inventing a price', async () => {
    const fetchImpl = (async () => {
      return { ok: false, status: 429, json: async () => ({}) } as Response;
    }) as typeof fetch;
    const client = new JupiterClient(fetchImpl);
    await assert.rejects(client.getPrice(mint), (err: unknown) => err instanceof Error && /429/.test(err.message));
  });

  it('returns null when the token is simply not listed', async () => {
    const fetchImpl = (async () => {
      return { ok: true, status: 200, json: async () => ({ data: {}, timeTaken: 0.01 }) } as Response;
    }) as typeof fetch;
    const client = new JupiterClient(fetchImpl);
    assert.equal(await client.getPrice(mint), null);
  });

  it('aborts a fetch that hangs past the timeout', async () => {
    const hanging = (async (_url: string, opts?: { signal?: AbortSignal }) => {
      await new Promise<void>((_resolve, reject) => {
        const signal = opts?.signal;
        if (signal === undefined) return;
        const abort = (): void => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      });
      throw new Error('unreachable');
    }) as typeof fetch;
    const client = new JupiterClient(hanging, 50);
    const started = Date.now();
    await assert.rejects(
      client.getPrice(mint),
      (err: unknown) => err instanceof Error && /did not answer within/.test(err.message),
    );
    assert.ok(Date.now() - started < 2000, 'should abort quickly, not hang forever');
  });
});

describe('pickPair', () => {
  const twoMint = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump';
  // TWO's real pairs, live 2026-12-10: the biggest pool is TWO/MM on
  // Meteora at $6.78, while the SOL pairs price TWO at ~$0.00141.
  const mmPair = facts({
    pairAddress: 'TWOMMPairAddress111111111111111111111111',
    dexId: 'meteora',
    tokenName: 'TwoStrangers',
    tokenSymbol: 'TWO',
    tokenMint: twoMint,
    quoteSymbol: 'MM',
    quoteMint: 'MMTokenMint1111111111111111111111111111',
    priceUsd: 6.78,
    liquidityUsd: 2_041_789,
  });
  const meteoraSolPair = facts({
    pairAddress: 'MeteoraSOLPair1111111111111111111111111',
    dexId: 'meteora',
    tokenName: 'TwoStrangers',
    tokenSymbol: 'TWO',
    tokenMint: twoMint,
    quoteSymbol: 'SOL',
    quoteMint: 'So11111111111111111111111111111111111111112',
    priceUsd: 0.001412,
    liquidityUsd: 158_539,
  });
  const pumpswapSolPair = facts({
    pairAddress: 'HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo',
    dexId: 'pumpswap',
    tokenName: 'TwoStrangers',
    tokenSymbol: 'TWO',
    tokenMint: twoMint,
    quoteSymbol: 'SOL',
    quoteMint: 'So11111111111111111111111111111111111111112',
    priceUsd: 0.001435,
    liquidityUsd: 118_181,
  });
  const pairs = [mmPair, meteoraSolPair, pumpswapSolPair];

  it('falls back to the biggest SOL-quoted pool when the biggest pool price is nonsense', () => {
    const chosen = pickPair(pairs, 0.00141);
    assert.equal(chosen.pairAddress, meteoraSolPair.pairAddress);
    assert.equal(chosen.priceUsd, 0.001412);
  });

  it('keeps the biggest pool when Jupiter agrees with it', () => {
    assert.equal(pickPair(pairs, 6.5).pairAddress, mmPair.pairAddress);
    assert.equal(pickPair([meteoraSolPair, pumpswapSolPair], 0.00141).pairAddress, meteoraSolPair.pairAddress);
  });

  it('keeps the biggest pool when there is no reference price', () => {
    assert.equal(pickPair(pairs, null).pairAddress, mmPair.pairAddress);
  });

  it('keeps the biggest pool when no SOL or stablecoin pool exists', () => {
    const onlyMm = [mmPair];
    assert.equal(pickPair(onlyMm, 0.00141).pairAddress, mmPair.pairAddress);
  });

  it('treats a 2x disagreement as agreement, and a bigger one as wild', () => {
    assert.equal(pickPair(pairs, 3.39).pairAddress, mmPair.pairAddress); // exactly 2x: still trusted
    assert.equal(pickPair(pairs, 3.0).pairAddress, meteoraSolPair.pairAddress); // 2.26x: not trusted
  });
});

describe('safetyLines', () => {
  function extras(over: Partial<SafetyExtras> = {}): SafetyExtras {
    return {
      rugState: 'ok',
      riskScore: 1,
      riskNames: [],
      riskDanger: false,
      mintAuthorityLive: false,
      freezeAuthorityLive: false,
      topHolderPct: 4.2,
      holders: 17341,
      lpLockedPct: 99.99,
      dexLabel: 'pumpswap',
      jupiterPrice: 0.00141,
      jupiterError: false,
      priceAgrees: true,
      priceFallback: false,
      ...over,
    };
  }

  it('reads like the plan example for TWO', () => {
    const lines = safetyLines(extras());
    assert.ok(lines[0]!.includes('Safety check (RugCheck): risk 1/100 — no red flags'));
    assert.ok(lines[0]!.includes('Mint and freeze authority are both gone'));
    assert.ok(lines[0]!.includes('Biggest holder owns 4.2% of supply across 17,341 holders'));
    assert.ok(lines[0]!.includes('The pumpswap liquidity is ~100% locked'));
    assert.ok(lines[1]!.includes('Second price (Jupiter): $0.00141 — matches Dexscreener'));
  });

  it('names the single warning for BONK', () => {
    const lines = safetyLines(
      extras({
        riskScore: 7,
        riskNames: ['Mutable metadata'],
        topHolderPct: 10.6,
        holders: 2130422,
        lpLockedPct: null,
        dexLabel: 'raydium',
        jupiterPrice: 0.000001857,
      }),
    );
    assert.ok(lines[0]!.includes('risk 7/100 — one warning (Mutable metadata)'));
    assert.ok(lines[0]!.includes('Biggest holder owns 10.6% of supply across 2,130,422 holders'));
    assert.ok(!lines[0]!.includes('locked'));
    assert.ok(lines[1]!.includes('Second price (Jupiter): $0.00000186 — matches Dexscreener'));
  });

  it('warns plainly when the mint authority is still live', () => {
    const lines = safetyLines(extras({ mintAuthorityLive: true, freezeAuthorityLive: true }));
    assert.ok(lines[0]!.includes('Mint authority is still live'));
    assert.ok(lines[0]!.includes('Freeze authority is still live'));
    assert.ok(!lines[0]!.includes('both gone'));
  });

  it('says so honestly when RugCheck did not answer', () => {
    const lines = safetyLines(extras({ rugState: 'error' }));
    assert.ok(lines[0]!.includes("the risk check didn't answer this time"));
    assert.ok(lines[0]!.includes('Dexscreener only'));
  });

  it('says so plainly when RugCheck has never seen the token', () => {
    const lines = safetyLines(extras({ rugState: 'not-found' }));
    assert.ok(lines[0]!.includes('RugCheck has no report for this token yet'));
  });

  it('says Jupiter did not answer instead of inventing a second price', () => {
    const lines = safetyLines(extras({ jupiterPrice: null, jupiterError: true, priceAgrees: null }));
    assert.ok(lines[1]!.includes("Second price (Jupiter): didn't answer this time"));
  });

  it('explains the fallback when the biggest pool price disagreed', () => {
    const lines = safetyLines(extras({ priceAgrees: false, priceFallback: true }));
    assert.ok(lines[1]!.includes("didn't match the biggest pool's price"));
    assert.ok(lines[1]!.includes('biggest pool priced in SOL instead'));
  });
});

describe('checkMessage with safety extras', () => {
  function extras(over: Partial<SafetyExtras> = {}): SafetyExtras {
    return {
      rugState: 'ok',
      riskScore: 1,
      riskNames: [],
      riskDanger: false,
      mintAuthorityLive: false,
      freezeAuthorityLive: false,
      topHolderPct: 4.2,
      holders: 17341,
      lpLockedPct: 99.99,
      dexLabel: 'pumpswap',
      jupiterPrice: 0.00141,
      jupiterError: false,
      priceAgrees: true,
      priceFallback: false,
      ...over,
    };
  }

  it('adds the safety block after the numbers and keeps the reply short', () => {
    const f = facts();
    const text = checkMessage(f, scoreToken(f), extras());
    assert.ok(text.includes('Safety check (RugCheck): risk 1/100'));
    assert.ok(text.includes('Second price (Jupiter): $0.00141'));
    assert.ok(text.indexOf('Safety check') > text.indexOf('Trades in the last 24h:'));
    assert.ok(text.includes('not financial advice'));
    assert.ok(text.length <= 4096);
  });

  it('does not change the score when safety data is added', () => {
    const f = facts();
    const plain = scoreToken(f);
    const withExtras = checkMessage(f, plain, extras());
    assert.ok(withExtras.includes(`My score: ${plain.score} out of 100`));
  });

  it('keeps the old reply shape when no safety data is passed', () => {
    const f = facts();
    const text = checkMessage(f, scoreToken(f));
    assert.ok(!text.includes('Safety check'));
    assert.ok(text.includes('only see what Dexscreener shows me'));
  });
});

describe('handler with RugCheck and Jupiter', () => {
  function tmpStatsPath(): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'radar-bot-safety-'));
    return { dir, path: join(dir, 'stats.json') };
  }

  function fakeTelegram(): { sent: { chatId: number; text: string }[]; client: TelegramClient } {
    const sent: { chatId: number; text: string }[] = [];
    const client = {
      sendMessage: async (chatId: number, text: string) => {
        sent.push({ chatId, text });
      },
    } as unknown as TelegramClient;
    return { sent, client };
  }

  function fakeDexList(pairs: PairFacts[] | null): DexscreenerClient {
    return {
      solanaPairs: async () => pairs,
      bestSolanaPair: async () => (pairs === null || pairs.length === 0 ? null : pairs[0]!),
    } as unknown as DexscreenerClient;
  }

  function fakeRug(report: RugCheckFacts | null, err?: Error): RugCheckClient {
    return {
      getReport: async () => {
        if (err !== undefined) throw err;
        return report;
      },
    } as unknown as RugCheckClient;
  }

  function fakeJup(price: number | null, err?: Error): JupiterClient {
    return {
      getPrice: async () => {
        if (err !== undefined) throw err;
        return price;
      },
    } as unknown as JupiterClient;
  }

  function update(text: string, updateId = 1): Parameters<typeof handleUpdate>[0] {
    return { update_id: updateId, message: { message_id: 1, chat: { id: 7, type: 'private' }, text } };
  }

  const twoMint = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump';
  const twoRug: RugCheckFacts = {
    mint: twoMint,
    riskScore: 1,
    risks: [],
    mintAuthorityLive: false,
    freezeAuthorityLive: false,
    topHolderPct: 4.2,
    holders: 17341,
    markets: [{ pairAddress: 'MeteoraSOLPair1111111111111111111111111', lpLockedPct: 40.2 }],
  };

  it('includes the safety block in a normal check reply', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update(twoMint),
        client,
        fakeDexList([
          facts({
            pairAddress: 'MeteoraSOLPair1111111111111111111111111',
            dexId: 'meteora',
            tokenName: 'TwoStrangers',
            tokenSymbol: 'TWO',
            tokenMint: twoMint,
            priceUsd: 0.001412,
            liquidityUsd: 158_539,
          }),
        ]),
        path,
        fakeRug(twoRug),
        fakeJup(0.00141),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('Safety check (RugCheck): risk 1/100 — no red flags'));
      assert.ok(sent[1]!.text.includes('Biggest holder owns 4.2%'));
      assert.ok(sent[1]!.text.includes('Second price (Jupiter): $0.00141 — matches Dexscreener'));
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still answers with the Dexscreener reply when RugCheck throws', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update(twoMint),
        client,
        fakeDexList([facts({ tokenName: 'TwoStrangers', tokenSymbol: 'TWO', tokenMint: twoMint })]),
        path,
        fakeRug(null, new Error('RugCheck answered 429')),
        fakeJup(0.00141),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('My score:'));
      assert.ok(sent[1]!.text.includes("the risk check didn't answer this time"));
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still answers with the Dexscreener reply when Jupiter throws', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update(twoMint),
        client,
        fakeDexList([facts({ tokenName: 'TwoStrangers', tokenSymbol: 'TWO', tokenMint: twoMint })]),
        path,
        fakeRug(twoRug),
        fakeJup(null, new Error('Jupiter answered 429')),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('My score:'));
      assert.ok(sent[1]!.text.includes("Second price (Jupiter): didn't answer this time"));
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never shows the $6.78 TWO/MM price: the fallback pair is scored instead', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      const mmPair = facts({
        pairAddress: 'TWOMMPairAddress111111111111111111111111',
        dexId: 'meteora',
        tokenName: 'TwoStrangers',
        tokenSymbol: 'TWO',
        tokenMint: twoMint,
        quoteSymbol: 'MM',
        quoteMint: 'MMTokenMint1111111111111111111111111111',
        priceUsd: 6.78,
        liquidityUsd: 2_041_789,
      });
      const meteoraSolPair = facts({
        pairAddress: 'MeteoraSOLPair1111111111111111111111111',
        dexId: 'meteora',
        tokenName: 'TwoStrangers',
        tokenSymbol: 'TWO',
        tokenMint: twoMint,
        quoteSymbol: 'SOL',
        quoteMint: 'So11111111111111111111111111111111111111112',
        priceUsd: 0.001412,
        liquidityUsd: 158_539,
      });
      await handleUpdate(update(twoMint), client, fakeDexList([mmPair, meteoraSolPair]), path, fakeRug(twoRug), fakeJup(0.00141));
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('Price: $0.001412'), `reply showed the wrong price: ${sent[1]!.text}`);
      assert.ok(!sent[1]!.text.includes('$6.78'), 'the nonsense MM price must never appear');
      assert.ok(sent[1]!.text.includes("didn't match the biggest pool's price"));
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseJupiterTokenInfo', () => {
  const jmail = '7tTKc4aSsiYzQVcusCrANqNwHd6nKXqQTc4pDp84pump';
  // The live v3 reply for Jmail (2026-12-11): Dexscreener has no pair for
  // it, but Jupiter lists a price, liquidity, created date and launchpad.
  const reply = {
    [jmail]: {
      usdPrice: 0.000001931243155251678,
      liquidity: 1721.2395388479292,
      createdAt: '2025-11-21T15:31:51Z',
      blockId: 474308100,
      decimals: 6,
      launchpad: 'pump.fun',
    },
  };

  it('reads price, liquidity, created date and launchpad from the live shape', () => {
    const info = parseJupiterTokenInfo(reply, jmail);
    assert.notEqual(info, null);
    assert.equal(info!.price, 0.000001931243155251678);
    assert.equal(info!.liquidity, 1721.2395388479292);
    assert.equal(info!.createdAtMs, Date.parse('2025-11-21T15:31:51Z'));
    assert.equal(info!.launchpad, 'pump.fun');
  });

  it('returns null when Jupiter lists no entry for the mint', () => {
    assert.equal(parseJupiterTokenInfo(reply, 'UnknownMint111111111111111111111111111'), null);
    assert.equal(parseJupiterTokenInfo({ data: {} }, jmail), null);
    assert.equal(parseJupiterTokenInfo({}, jmail), null);
  });

  it('tolerates a data wrapper and a price field, and nulls bad fields', () => {
    const info = parseJupiterTokenInfo({ data: { [jmail]: { price: 0.00141, createdAt: 'not a date' } } }, jmail);
    assert.notEqual(info, null);
    assert.equal(info!.price, 0.00141);
    assert.equal(info!.liquidity, null);
    assert.equal(info!.createdAtMs, null);
    assert.equal(info!.launchpad, null);
  });

  it('keeps parseJupiterPrice reading the same price', () => {
    assert.equal(parseJupiterPrice(reply, jmail), 0.000001931243155251678);
  });
});

describe('fallbackMessage', () => {
  const jmail = '7tTKc4aSsiYzQVcusCrANqNwHd6nKXqQTc4pDp84pump';

  function fullExtras(over: Partial<FallbackExtras> = {}): FallbackExtras {
    return {
      jupiterPrice: 0.00000193,
      jupiterError: false,
      jupiterLiquidity: 1721,
      jupiterCreatedAtMs: Date.parse('2025-11-21T15:31:51Z'),
      jupiterLaunchpad: 'pump.fun',
      rugState: 'ok',
      riskScore: 1,
      riskNames: [],
      riskDanger: false,
      mintAuthorityLive: false,
      freezeAuthorityLive: false,
      topHolderPct: 4.2,
      holders: 17341,
      ...over,
    };
  }

  it('shows the Jupiter numbers and the RugCheck read, and no score', () => {
    const text = fallbackMessage(jmail, fullExtras());
    assert.ok(text.includes('Dexscreener has no trading pair'), text);
    assert.ok(text.includes('Price (Jupiter): $0.00000193'), text);
    assert.ok(text.includes('Liquidity (Jupiter): $1,721'), text);
    assert.ok(text.includes('created 21 Nov 2025'), text);
    assert.ok(text.includes('launched on pump.fun'), text);
    assert.ok(text.includes('Safety check (RugCheck): risk 1/100 — no red flags'), text);
    assert.ok(text.includes('Mint and freeze authority are both gone'), text);
    assert.ok(text.includes("can't give you a score out of 100"), text);
    assert.ok(!text.includes('My score:'), 'a fallback reply must never carry a score');
  });

  it('says plainly when RugCheck has no report', () => {
    const text = fallbackMessage(jmail, fullExtras({ rugState: 'not-found', riskScore: null }));
    assert.ok(text.includes('RugCheck has no report for this token yet'), text);
    assert.ok(text.includes('Price (Jupiter): $0.00000193'), text);
  });

  it('says plainly when Jupiter did not answer', () => {
    const text = fallbackMessage(jmail, fullExtras({ jupiterPrice: null, jupiterError: true, jupiterLiquidity: null, jupiterCreatedAtMs: null, jupiterLaunchpad: null }));
    assert.ok(text.includes("Jupiter didn't answer this time"), text);
    assert.ok(text.includes('risk 1/100'), text);
  });

  it('says plainly when Jupiter lists no price', () => {
    const text = fallbackMessage(jmail, fullExtras({ jupiterPrice: null, jupiterLiquidity: 1721 }));
    assert.ok(text.includes('Jupiter lists no price for this token'), text);
    assert.ok(text.includes('Liquidity (Jupiter): $1,721'), text);
  });
});

describe('Dexscreener-empty fallback', () => {
  function tmpStatsPath(): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'radar-bot-fallback-'));
    return { dir, path: join(dir, 'stats.json') };
  }

  function fakeTelegram(): { sent: { chatId: number; text: string }[]; client: TelegramClient } {
    const sent: { chatId: number; text: string }[] = [];
    const client = {
      sendMessage: async (chatId: number, text: string) => {
        sent.push({ chatId, text });
      },
    } as unknown as TelegramClient;
    return { sent, client };
  }

  function fakeDexEmpty(): DexscreenerClient {
    return { solanaPairs: async () => null } as unknown as DexscreenerClient;
  }

  function fakeRug(report: RugCheckFacts | null, err?: Error): RugCheckClient {
    return {
      getReport: async () => {
        if (err !== undefined) throw err;
        return report;
      },
    } as unknown as RugCheckClient;
  }

  function fakeJupInfo(info: JupiterTokenInfo | null, err?: Error): JupiterClient {
    return {
      getPrice: async () => {
        if (err !== undefined) throw err;
        return info?.price ?? null;
      },
      getTokenInfo: async () => {
        if (err !== undefined) throw err;
        return info;
      },
    } as unknown as JupiterClient;
  }

  function update(text: string, updateId = 1): Parameters<typeof handleUpdate>[0] {
    return { update_id: updateId, message: { message_id: 1, chat: { id: 7, type: 'private' }, text } };
  }

  // Jmail, live numbers 2026-12-11: Dexscreener has no pair, Jupiter has a
  // price, RugCheck has a report.
  const jmail = '7tTKc4aSsiYzQVcusCrANqNwHd6nKXqQTc4pDp84pump';
  const jmailInfo: JupiterTokenInfo = {
    price: 0.00000193,
    liquidity: 1721,
    createdAtMs: Date.parse('2025-11-21T15:31:51Z'),
    launchpad: 'pump.fun',
  };
  const jmailRug: RugCheckFacts = {
    mint: jmail,
    riskScore: 1,
    risks: [],
    mintAuthorityLive: false,
    freezeAuthorityLive: false,
    topHolderPct: 4.2,
    holders: 17341,
    markets: [],
  };

  it('sends a fallback read when Dexscreener is empty but Jupiter and RugCheck know the token', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update(jmail), client, fakeDexEmpty(), path, fakeRug(jmailRug), fakeJupInfo(jmailInfo));
      assert.equal(sent.length, 2);
      assert.equal(sent[0]!.text, CHECKING_TEXT);
      assert.ok(sent[1]!.text.includes('Dexscreener has no trading pair'), sent[1]!.text);
      assert.ok(sent[1]!.text.includes('Price (Jupiter): $0.00000193'), sent[1]!.text);
      assert.ok(sent[1]!.text.includes('Liquidity (Jupiter): $1,721'), sent[1]!.text);
      assert.ok(sent[1]!.text.includes('risk 1/100 — no red flags'), sent[1]!.text);
      assert.ok(!sent[1]!.text.includes('My score:'), 'a fallback reply must never carry a score');
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends not-found when neither Jupiter nor RugCheck knows the token', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update(jmail), client, fakeDexEmpty(), path, fakeRug(null), fakeJupInfo(null));
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes("couldn't find a Solana trading pair"), sent[1]!.text);
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends a fallback with a no-report line when RugCheck has never seen the token', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update(jmail), client, fakeDexEmpty(), path, fakeRug(null), fakeJupInfo(jmailInfo));
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('Price (Jupiter): $0.00000193'), sent[1]!.text);
      assert.ok(sent[1]!.text.includes('RugCheck has no report for this token yet'), sent[1]!.text);
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends a fallback when Jupiter errors but RugCheck knows the token', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update(jmail),
        client,
        fakeDexEmpty(),
        path,
        fakeRug(jmailRug),
        fakeJupInfo(null, new Error('Jupiter answered 429')),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes("Jupiter didn't answer this time"), sent[1]!.text);
      assert.ok(sent[1]!.text.includes('risk 1/100'), sent[1]!.text);
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends a fallback when Jupiter knows the token but lists no price', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update(jmail),
        client,
        fakeDexEmpty(),
        path,
        fakeRug(jmailRug),
        fakeJupInfo({ price: null, liquidity: 1721, createdAtMs: null, launchpad: null }),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('Jupiter lists no price for this token'), sent[1]!.text);
      assert.ok(sent[1]!.text.includes('Liquidity (Jupiter): $1,721'), sent[1]!.text);
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseLatestProfiles', () => {
  // Two real Solana mints from the live feed (2026-12-11).
  const mintA = '8hDKCWvoEsYhuVUgAnHAAGMh6suLGeTvNMKkhjHpump';
  const mintB = '567f47nbZJqnatd7xNJXyMFQLTd3k2R1arr2UmQipump';

  it('keeps Solana profiles newest-first and skips everything else', () => {
    const data = [
      { chainId: 'solana', tokenAddress: mintA },
      { chainId: 'ethereum', tokenAddress: '0x1234567890abcdef1234567890abcdef12345678' },
      { chainId: 'solana', tokenAddress: mintB },
      { chainId: 'bsc', tokenAddress: mintA },
      { chainId: 'solana', tokenAddress: mintA }, // duplicate
    ];
    assert.deepEqual(parseLatestProfiles(data), [mintA, mintB]);
  });

  it('skips malformed entries without failing', () => {
    const data = [
      null,
      'junk',
      42,
      { chainId: 'solana' },
      { chainId: 'solana', tokenAddress: 123 },
      { chainId: 'solana', tokenAddress: 'not-an-address' },
      { tokenAddress: mintA },
      { chainId: 'solana', tokenAddress: mintA },
    ];
    assert.deepEqual(parseLatestProfiles(data), [mintA]);
  });

  it('returns an empty list for a non-array reply or an empty array', () => {
    assert.deepEqual(parseLatestProfiles(null), []);
    assert.deepEqual(parseLatestProfiles({ pairs: [] }), []);
    assert.deepEqual(parseLatestProfiles([]), []);
  });
});

describe('LaunchesClient', () => {
  function fakeFetch(status: number, body: unknown, calls?: { count: number }): typeof fetch {
    return (async () => {
      if (calls !== undefined) calls.count += 1;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      } as unknown as Response;
    }) as unknown as typeof fetch;
  }

  const mintA = '8hDKCWvoEsYhuVUgAnHAAGMh6suLGeTvNMKkhjHpump';
  const mintB = '567f47nbZJqnatd7xNJXyMFQLTd3k2R1arr2UmQipump';
  const mintC = 'Ais1D9iQ4EQ16pZYTdKVqX41bTNwhSw9dRT59CTJpump';

  it('returns the newest Solana addresses, up to the count asked for', async () => {
    const client = new LaunchesClient(
      fakeFetch(200, [
        { chainId: 'solana', tokenAddress: mintA },
        { chainId: 'solana', tokenAddress: mintB },
        { chainId: 'solana', tokenAddress: mintC },
        { chainId: 'bsc', tokenAddress: mintA },
      ]),
    );
    assert.deepEqual(await client.getLatestSolana(2), [mintA, mintB]);
    assert.deepEqual(await client.getLatestSolana(5), [mintA, mintB, mintC]);
  });

  it('caches the list for 60s: a second call never touches the network', async () => {
    const calls = { count: 0 };
    const client = new LaunchesClient(
      fakeFetch(200, [{ chainId: 'solana', tokenAddress: mintA }], calls),
    );
    await client.getLatestSolana(5);
    await client.getLatestSolana(5);
    assert.equal(calls.count, 1);
  });

  it('throws a LaunchesError when Dexscreener answers with an error', async () => {
    const client = new LaunchesClient(fakeFetch(500, { error: 'boom' }));
    await assert.rejects(() => client.getLatestSolana(5), LaunchesError);
  });

  it('retries once when the first fetch times out, then returns the profiles', async () => {
    const calls = { count: 0 };
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'AbortError' });
    const fetchImpl = (async () => {
      calls.count += 1;
      if (calls.count === 1) throw timeout;
      return {
        ok: true,
        status: 200,
        json: async () => [{ chainId: 'solana', tokenAddress: mintA }],
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const client = new LaunchesClient(fetchImpl, 10_000, 0);
    assert.deepEqual(await client.getLatestSolana(5), [mintA]);
    assert.equal(calls.count, 2, 'one timeout then one good attempt');
  });

  it('retries once on a plain network failure too', async () => {
    const calls = { count: 0 };
    const fetchImpl = (async () => {
      calls.count += 1;
      if (calls.count === 1) throw new Error('fetch failed');
      return {
        ok: true,
        status: 200,
        json: async () => [{ chainId: 'solana', tokenAddress: mintA }],
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const client = new LaunchesClient(fetchImpl, 10_000, 0);
    assert.deepEqual(await client.getLatestSolana(5), [mintA]);
    assert.equal(calls.count, 2);
  });

  it('fails after two timeouts — no third attempt', async () => {
    const calls = { count: 0 };
    const fetchImpl = (async () => {
      calls.count += 1;
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'AbortError' });
    }) as unknown as typeof fetch;
    const client = new LaunchesClient(fetchImpl, 10_000, 0);
    await assert.rejects(
      () => client.getLatestSolana(5),
      (err: unknown) => {
        assert.ok(err instanceof LaunchesError);
        assert.ok((err as Error).message.includes('did not answer within 10s'), (err as Error).message);
        return true;
      },
    );
    assert.equal(calls.count, 2, 'one retry only, never a third attempt');
  });

  it('does not retry a 200 with no usable profiles', async () => {
    const calls = { count: 0 };
    const client = new LaunchesClient(fakeFetch(200, [], calls), 10_000, 0);
    assert.deepEqual(await client.getLatestSolana(5), []);
    assert.equal(calls.count, 1, 'an empty feed is a real answer, not a retry case');
  });

  it('does not retry an error status', async () => {
    const calls = { count: 0 };
    const client = new LaunchesClient(fakeFetch(500, { error: 'boom' }, calls), 10_000, 0);
    await assert.rejects(() => client.getLatestSolana(5), LaunchesError);
    assert.equal(calls.count, 1, 'a 500 is a real answer, not a retry case');
  });

  it('returns however many Solana profiles there are when fewer than asked', async () => {
    const client = new LaunchesClient(fakeFetch(200, [{ chainId: 'solana', tokenAddress: mintA }]));
    assert.deepEqual(await client.getLatestSolana(5), [mintA]);
  });
});

describe('launchesMessage', () => {
  const mintA = '8hDKCWvoEsYhuVUgAnHAAGMh6suLGeTvNMKkhjHpump';
  const mintB = '567f47nbZJqnatd7xNJXyMFQLTd3k2R1arr2UmQipump';

  function scored(over: Partial<LaunchEntry> = {}): LaunchEntry {
    return {
      kind: 'scored',
      name: 'TwoStrangers',
      symbol: 'TWO',
      mint: mintA,
      priceUsd: 0.001412,
      liquidityUsd: 158_539,
      score: 64,
      verdict: 'careful',
      ...over,
    } as LaunchEntry;
  }

  it('shows each scored launch with name, score, verdict, price, liquidity and mint', () => {
    const text = launchesMessage([
      scored(),
      scored({ name: 'Bonk', symbol: 'BONK', mint: mintB, priceUsd: 0.00000186, liquidityUsd: 2_000_000, score: 69, verdict: 'careful' }),
    ]);
    assert.ok(text.includes('🆕 Newest Solana launches'), text);
    assert.ok(text.includes('1. TwoStrangers (TWO) — 64/100 · ⚠️ Be careful'), text);
    assert.ok(text.includes('$0.00141'), text);
    assert.ok(text.includes('$158,539'), text);
    assert.ok(text.includes(mintA), text);
    assert.ok(text.includes('2. Bonk (BONK) — 69/100'), text);
    assert.ok(text.includes(mintB), text);
    assert.ok(text.includes('newest tokens with a Dexscreener profile'), text);
  });

  it('shows a no-pool entry with no invented score', () => {
    const text = launchesMessage([{ kind: 'fallback', mint: mintA, priceUsd: 0.00000193, liquidityUsd: 1721 }]);
    assert.ok(text.includes('No pool yet'), text);
    assert.ok(text.includes('$0.00000193'), text);
    assert.ok(text.includes('$1,721'), text);
    assert.ok(text.includes(mintA), text);
    assert.ok(!text.includes('/100'), 'a feed with only a no-pool entry must show no score');
  });

  it('says so honestly when no launch could be read', () => {
    const text = launchesMessage([]);
    assert.ok(text.includes("couldn't read any of them"), text);
  });
});

describe('checkToken', () => {
  function fakeDexList(pairs: PairFacts[] | null, err?: Error): DexscreenerClient {
    return {
      solanaPairs: async () => {
        if (err !== undefined) throw err;
        return pairs;
      },
    } as unknown as DexscreenerClient;
  }

  function fakeRug(report: RugCheckFacts | null, err?: Error): RugCheckClient {
    return {
      getReport: async () => {
        if (err !== undefined) throw err;
        return report;
      },
    } as unknown as RugCheckClient;
  }

  function fakeJup(price: number | null, err?: Error): JupiterClient {
    return {
      getPrice: async () => {
        if (err !== undefined) throw err;
        return price;
      },
      getTokenInfo: async () => {
        if (err !== undefined) throw err;
        return price === null ? null : { price, liquidity: null, createdAtMs: null, launchpad: null };
      },
    } as unknown as JupiterClient;
  }

  const twoMint = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump';

  it('returns a scored outcome with facts, result and extras', async () => {
    const outcome = await checkToken(
      twoMint,
      fakeDexList([facts({ tokenName: 'TwoStrangers', tokenSymbol: 'TWO', tokenMint: twoMint })]),
      fakeRug(null),
      fakeJup(0.00141),
    );
    assert.equal(outcome.kind, 'scored');
    if (outcome.kind === 'scored') {
      assert.equal(outcome.facts.tokenSymbol, 'TWO');
      assert.ok(outcome.result.score >= 0 && outcome.result.score <= 100);
    }
  });

  it('returns an error outcome when Dexscreener throws, instead of throwing', async () => {
    const outcome = await checkToken(
      twoMint,
      fakeDexList(null, new Error('Dexscreener answered 500')),
      fakeRug(null),
      fakeJup(null),
    );
    assert.equal(outcome.kind, 'error');
  });
});

describe('handler /new', () => {
  function tmpStatsPath(): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'radar-bot-new-'));
    return { dir, path: join(dir, 'stats.json') };
  }

  function fakeTelegram(): { sent: { chatId: number; text: string }[]; client: TelegramClient } {
    const sent: { chatId: number; text: string }[] = [];
    const client = {
      sendMessage: async (chatId: number, text: string) => {
        sent.push({ chatId, text });
      },
    } as unknown as TelegramClient;
    return { sent, client };
  }

  function fakeLaunches(addresses: string[], err?: Error): LaunchesClient {
    return {
      getLatestSolana: async () => {
        if (err !== undefined) throw err;
        return addresses;
      },
    } as unknown as LaunchesClient;
  }

  function fakeDexByMint(byMint: Record<string, PairFacts[] | null>, err?: Error): DexscreenerClient {
    return {
      solanaPairs: async (address: string) => {
        if (err !== undefined) throw err;
        return byMint[address] ?? null;
      },
    } as unknown as DexscreenerClient;
  }

  function fakeRug(report: RugCheckFacts | null, err?: Error): RugCheckClient {
    return {
      getReport: async () => {
        if (err !== undefined) throw err;
        return report;
      },
    } as unknown as RugCheckClient;
  }

  function fakeJupBatch(infos: Record<string, JupiterTokenInfo | null>, err?: Error): JupiterClient {
    return {
      getPrice: async (mint: string) => {
        if (err !== undefined) throw err;
        return infos[mint]?.price ?? null;
      },
      getTokenInfo: async (mint: string) => {
        if (err !== undefined) throw err;
        return infos[mint] ?? null;
      },
      getTokenInfos: async (mints: string[]) => {
        if (err !== undefined) throw err;
        return new Map(mints.map((m) => [m, infos[m] ?? null] as const));
      },
    } as unknown as JupiterClient;
  }

  function update(text: string, updateId = 1): Parameters<typeof handleUpdate>[0] {
    return { update_id: updateId, message: { message_id: 1, chat: { id: 7, type: 'private' }, text } };
  }

  const mintA = '8hDKCWvoEsYhuVUgAnHAAGMh6suLGeTvNMKkhjHpump';
  const mintB = '7tTKc4aSsiYzQVcusCrANqNwHd6nKXqQTc4pDp84pump';
  const jmailInfo: JupiterTokenInfo = {
    price: 0.00000193,
    liquidity: 1721,
    createdAtMs: Date.parse('2025-11-21T15:31:51Z'),
    launchpad: 'pump.fun',
  };

  it('returns a feed with a scored line and a no-pool line, and never counts it', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('/new'),
        client,
        fakeDexByMint({
          [mintA]: [facts({ tokenName: 'Alpha Token', tokenSymbol: 'ALPHA', tokenMint: mintA, priceUsd: 0.002, liquidityUsd: 50_000 })],
          [mintB]: null,
        }),
        path,
        fakeRug(null),
        fakeJupBatch({ [mintB]: jmailInfo }),
        fakeLaunches([mintA, mintB]),
      );
      assert.equal(sent.length, 2, `expected note + feed, got: ${JSON.stringify(sent.map((s) => s.text.slice(0, 60)))}`);
      assert.equal(sent[0]!.text, NEW_CHECKING_TEXT);
      assert.ok(sent[1]!.text.includes('🆕 Newest Solana launches'), sent[1]!.text);
      assert.ok(sent[1]!.text.includes('1. Alpha Token (ALPHA) — '), sent[1]!.text);
      assert.ok(sent[1]!.text.includes('/100'), sent[1]!.text);
      assert.ok(sent[1]!.text.includes(mintA), sent[1]!.text);
      assert.ok(sent[1]!.text.includes('2. No pool yet'), sent[1]!.text);
      assert.ok(sent[1]!.text.includes('$0.00000193'), sent[1]!.text);
      assert.ok(sent[1]!.text.includes(mintB), sent[1]!.text);
      assert.ok(sent[1]!.text.includes('newest tokens with a Dexscreener profile'), sent[1]!.text);
      assert.equal(readStats(path).checks, 0, 'a /new feed must never count on the private counter');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('answers with one honest line when the profiles feed does not answer', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('/new'),
        client,
        fakeDexByMint({}),
        path,
        fakeRug(null),
        fakeJupBatch({}),
        fakeLaunches([], new Error('Dexscreener answered 500 for the newest launches')),
      );
      assert.equal(sent.length, 2);
      assert.equal(sent[1]!.text, LAUNCHES_ERROR_TEXT);
      assert.equal(readStats(path).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips unreadable tokens and says so honestly when none could be read', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('/new'),
        client,
        fakeDexByMint({}, new Error('Dexscreener answered 500')),
        path,
        fakeRug(null),
        fakeJupBatch({}),
        fakeLaunches([mintA, mintB]),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes("couldn't read any of them"), sent[1]!.text);
      assert.equal(readStats(path).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows fewer than five when the feed lists fewer Solana launches', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('/new'),
        client,
        fakeDexByMint({
          [mintA]: [facts({ tokenName: 'Alpha Token', tokenSymbol: 'ALPHA', tokenMint: mintA })],
        }),
        path,
        fakeRug(null),
        fakeJupBatch({}),
        fakeLaunches([mintA]),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('1. Alpha Token (ALPHA)'), sent[1]!.text);
      assert.ok(!sent[1]!.text.includes('2. '), 'only one launch was listed, so only one may show');
      assert.equal(readStats(path).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/help mentions /new', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update('/help'), client, fakeDexByMint({}), path, fakeRug(null), fakeJupBatch({}));
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('/new'), sent[0]!.text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('WatchlistStore', () => {
  function tmpStore(): { dir: string; path: string; store: WatchlistStore } {
    const dir = mkdtempSync(join(tmpdir(), 'radar-bot-watchlist-'));
    const path = join(dir, 'watchlists.json');
    return { dir, path, store: new WatchlistStore(path) };
  }

  function token(over: Partial<{ name: string; symbol: string; priceUsd: number | null; score: number | null }> = {}) {
    return {
      name: 'TwoStrangers',
      symbol: 'TWO',
      priceUsd: 0.00141,
      score: 65,
      addedAt: '2026-12-11T06:00:00.000Z',
      ...over,
    };
  }

  const mintA = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump';
  const mintB = '7tTKc4aSsiYzQVcusCrANqNwHd6nKXqQTc4pDp84pump';

  it('adds, lists, counts and removes one token', () => {
    const { dir, store } = tmpStore();
    try {
      assert.equal(store.count(7), 0);
      assert.deepEqual(store.list(7), []);
      assert.equal(store.add(7, mintA, token()), 'added');
      assert.equal(store.count(7), 1);
      assert.equal(store.has(7, mintA), true);
      const [entry] = store.list(7);
      assert.equal(entry!.mint, mintA);
      assert.equal(entry!.name, 'TwoStrangers');
      assert.equal(entry!.score, 65);
      const removed = store.remove(7, mintA);
      assert.equal(removed?.name, 'TwoStrangers');
      assert.equal(store.count(7), 0);
      assert.equal(store.remove(7, mintA), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a duplicate add changes nothing', () => {
    const { dir, store } = tmpStore();
    try {
      assert.equal(store.add(7, mintA, token()), 'added');
      assert.equal(store.add(7, mintA, token({ score: 10 })), 'duplicate');
      assert.equal(store.list(7)[0]!.score, 65, 'the first baseline must survive a duplicate add');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops at ten tokens per chat', () => {
    const { dir, store } = tmpStore();
    try {
      for (let i = 0; i < MAX_WATCHED_PER_CHAT; i++) {
        assert.equal(store.add(7, `Mint${i}11111111111111111111111111111111`, token()), 'added');
      }
      assert.equal(store.count(7), MAX_WATCHED_PER_CHAT);
      assert.equal(store.add(7, mintA, token()), 'full');
      assert.equal(store.count(7), MAX_WATCHED_PER_CHAT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps chats apart', () => {
    const { dir, store } = tmpStore();
    try {
      store.add(7, mintA, token());
      store.add(8, mintB, token({ name: 'Jmail', symbol: 'Jmail' }));
      assert.equal(store.count(7), 1);
      assert.equal(store.count(8), 1);
      assert.equal(store.has(7, mintB), false);
      assert.equal(store.list(8)[0]!.name, 'Jmail');
      assert.equal(store.remove(8, mintB)?.name, 'Jmail');
      assert.equal(store.count(7), 1, 'removing from one chat must not touch the other');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updateSeen changes only the fields given', () => {
    const { dir, store } = tmpStore();
    try {
      store.add(7, mintA, token());
      assert.equal(store.updateSeen(7, mintA, { priceUsd: 0.0018 }), true);
      const [entry] = store.list(7);
      assert.equal(entry!.priceUsd, 0.0018);
      assert.equal(entry!.score, 65);
      assert.equal(entry!.addedAt, '2026-12-11T06:00:00.000Z');
      assert.equal(store.updateSeen(7, mintB, { priceUsd: 1 }), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('survives a restart: a new store reads the same file', () => {
    const { dir, path, store } = tmpStore();
    try {
      store.add(7, mintA, token());
      const reloaded = new WatchlistStore(path);
      assert.equal(reloaded.count(7), 1);
      assert.equal(reloaded.list(7)[0]!.mint, mintA);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a missing or corrupt file loads as empty, never throws', () => {
    const { dir, path } = tmpStore();
    try {
      assert.deepEqual(new WatchlistStore(path).list(7), []);
      writeFileSync(path, '{not json', 'utf-8');
      assert.deepEqual(new WatchlistStore(path).list(7), []);
      writeFileSync(path, '{"7": {"mint": "not a token"}}', 'utf-8');
      assert.deepEqual(new WatchlistStore(path).list(7), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('alertReasons', () => {
  it('a price move of exactly 20% alerts, 19.9% does not', () => {
    assert.equal(alertReasons({ priceUsd: 0.001, score: 65 }, { priceUsd: 0.0012, score: 65 }).length, 1);
    assert.equal(alertReasons({ priceUsd: 0.001, score: 65 }, { priceUsd: 0.0012, score: 65 })[0]!.kind, 'price');
    assert.deepEqual(alertReasons({ priceUsd: 0.001, score: 65 }, { priceUsd: 0.001199, score: 65 }), []);
  });

  it('a price move of exactly -20% alerts, -19% does not', () => {
    const reasons = alertReasons({ priceUsd: 0.001, score: 65 }, { priceUsd: 0.0008, score: 65 });
    assert.equal(reasons.length, 1);
    assert.equal(reasons[0]!.kind, 'price');
    assert.ok((reasons[0] as { pct: number }).pct < 0, 'the reason must carry the downward move');
    assert.deepEqual(alertReasons({ priceUsd: 0.001, score: 65 }, { priceUsd: 0.00081, score: 65 }), []);
  });

  it('a score move of exactly 10 points alerts, 9 does not', () => {
    assert.equal(alertReasons({ priceUsd: 1, score: 60 }, { priceUsd: 1, score: 70 }).length, 2, '10 points up also newly reaches 70');
    assert.equal(alertReasons({ priceUsd: 1, score: 60 }, { priceUsd: 1, score: 69 }).length, 0);
    assert.equal(alertReasons({ priceUsd: 1, score: 80 }, { priceUsd: 1, score: 70 })[0]!.kind, 'score');
    assert.deepEqual(alertReasons({ priceUsd: 1, score: 80 }, { priceUsd: 1, score: 71 }), []);
  });

  it('newly reaching 70 alerts even on a 1-point move', () => {
    const reasons = alertReasons({ priceUsd: 1, score: 69 }, { priceUsd: 1, score: 70 });
    assert.equal(reasons.length, 1);
    assert.equal(reasons[0]!.kind, 'solid');
    assert.deepEqual(alertReasons({ priceUsd: 1, score: 71 }, { priceUsd: 1, score: 72 }), []);
  });

  it('a big score jump carries both the move and the newly-solid reason', () => {
    const kinds = alertReasons({ priceUsd: 1, score: 60 }, { priceUsd: 1, score: 74 }).map((r) => r.kind);
    assert.deepEqual(kinds, ['score', 'solid']);
  });

  it('nothing alerts when nothing moved', () => {
    assert.deepEqual(alertReasons({ priceUsd: 0.001, score: 65 }, { priceUsd: 0.001, score: 65 }), []);
  });

  it('a missing price or score simply skips that test, never alerts on it', () => {
    assert.deepEqual(alertReasons({ priceUsd: null, score: null }, { priceUsd: 0.001, score: 65 }), []);
    assert.deepEqual(alertReasons({ priceUsd: 0.001, score: null }, { priceUsd: 0.0013, score: null }).map((r) => r.kind), ['price']);
    assert.deepEqual(alertReasons({ priceUsd: 0.001, score: 65 }, { priceUsd: null, score: 65 }), []);
  });
});

describe('watchAlertMessage and watchlistMessage', () => {
  it('an alert says which way, how far, and which token', () => {
    const text = watchAlertMessage('TwoStrangers', 'TWO', 'MintAddress111111111111111111111111111', [
      { kind: 'price', pct: 24.3, from: 0.00142, to: 0.00176 },
      { kind: 'score', from: 62, to: 74 },
      { kind: 'solid', score: 74 },
    ]);
    assert.ok(text.includes('🔔 TwoStrangers (TWO) moved'), text);
    assert.ok(text.includes('up 24%'), text);
    assert.ok(text.includes('Score: 74/100'), text);
    assert.ok(text.includes('solid territory'), text);
    assert.ok(text.includes('MintAddress111111111111111111111111111'), text);
  });

  it('a downward price alert says down', () => {
    const text = watchAlertMessage('TwoStrangers', 'TWO', 'MintAddress111111111111111111111111111', [
      { kind: 'price', pct: -21, from: 0.001, to: 0.00079 },
    ]);
    assert.ok(text.includes('down 21%'), text);
  });

  it('the list shows price and score per token, and the empty list says so plainly', () => {
    assert.equal(watchlistMessage([]), WATCHLIST_EMPTY_TEXT);
    const text = watchlistMessage([
      { mint: 'MintA11111111111111111111111111111111', name: 'TwoStrangers', symbol: 'TWO', priceUsd: 0.00141, score: 65, addedAt: '2026-12-11T06:00:00.000Z' },
      { mint: 'MintB11111111111111111111111111111111', name: 'MintB11111111111111111111111111111111', symbol: '', priceUsd: 0.00000193, score: null, addedAt: '2026-12-11T06:00:00.000Z' },
    ]);
    assert.ok(text.includes('1. TwoStrangers (TWO) — 65/100'), text);
    assert.ok(text.includes('2. MintB11111111111111111111111111111111 — no pool yet'), text);
  });
});

describe('pollWatchlistsOnce', () => {
  function tmpStore(): { dir: string; store: WatchlistStore } {
    const dir = mkdtempSync(join(tmpdir(), 'radar-bot-poll-'));
    return { dir, store: new WatchlistStore(join(dir, 'watchlists.json')) };
  }

  function fakeTelegram(throwOnSend = false): { sent: { chatId: number; text: string }[]; client: TelegramClient } {
    const sent: { chatId: number; text: string }[] = [];
    const client = {
      sendMessage: async (chatId: number, text: string) => {
        if (throwOnSend) throw new Error('Telegram did not answer sendMessage');
        sent.push({ chatId, text });
      },
    } as unknown as TelegramClient;
    return { sent, client };
  }

  function fakeDexByMint(byMint: Record<string, PairFacts[] | null>, err?: Error): DexscreenerClient {
    return {
      solanaPairs: async (address: string) => {
        if (err !== undefined) throw err;
        return byMint[address] ?? null;
      },
    } as unknown as DexscreenerClient;
  }

  function fakeRug(report: RugCheckFacts | null): RugCheckClient {
    return { getReport: async () => report } as unknown as RugCheckClient;
  }

  function fakeJup(infos: Record<string, JupiterTokenInfo | null> = {}): JupiterClient {
    return {
      getPrice: async (mint: string) => infos[mint]?.price ?? null,
      getTokenInfo: async (mint: string) => infos[mint] ?? null,
      getTokenInfos: async (mints: string[]) => new Map(mints.map((m) => [m, infos[m] ?? null] as const)),
    } as unknown as JupiterClient;
  }

  const twoMint = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump';
  const jmailMint = '7tTKc4aSsiYzQVcusCrANqNwHd6nKXqQTc4pDp84pump';

  function watched(over: Partial<{ name: string; symbol: string; priceUsd: number | null; score: number | null }> = {}) {
    return {
      name: 'TwoStrangers',
      symbol: 'TWO',
      priceUsd: 1.0,
      score: 65,
      addedAt: '2026-12-11T06:00:00.000Z',
      ...over,
    };
  }

  it('a 30% price jump alerts once, then never again on the same price', async () => {
    const { dir, store } = tmpStore();
    try {
      store.add(7, twoMint, watched());
      let current = facts({ tokenName: 'TwoStrangers', tokenSymbol: 'TWO', tokenMint: twoMint, priceUsd: 1.3 });
      const { sent, client } = fakeTelegram();
      const round1 = await pollWatchlistsOnce(store, client, fakeDexByMint({ [twoMint]: [current] }), fakeRug(null), fakeJup());
      assert.deepEqual(round1, { checked: 1, alerted: 1 });
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('🔔 TwoStrangers (TWO) moved'), sent[0]!.text);
      assert.ok(sent[0]!.text.includes('up 30%'), sent[0]!.text);
      assert.equal(store.list(7)[0]!.priceUsd, 1.3, 'the baseline must move to the new price after the alert');
      // Same price again: nothing to alert on any more.
      const round2 = await pollWatchlistsOnce(store, client, fakeDexByMint({ [twoMint]: [current] }), fakeRug(null), fakeJup());
      assert.deepEqual(round2, { checked: 1, alerted: 0 });
      assert.equal(sent.length, 1, 'the same move must never alert twice');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a score drop of 10+ points alerts on the score alone', async () => {
    const { dir, store } = tmpStore();
    try {
      const base = scoreToken(facts({ tokenName: 'TwoStrangers', tokenSymbol: 'TWO', tokenMint: twoMint }));
      store.add(7, twoMint, watched({ score: base.score }));
      const thin = facts({
        tokenName: 'TwoStrangers',
        tokenSymbol: 'TWO',
        tokenMint: twoMint,
        priceUsd: 1.0,
        liquidityUsd: 1_000,
        fdv: 5_000_000,
      });
      assert.ok(scoreToken(thin).score <= base.score - 10, 'the fixture must actually drop the score 10+ points');
      const { sent, client } = fakeTelegram();
      const round = await pollWatchlistsOnce(store, client, fakeDexByMint({ [twoMint]: [thin] }), fakeRug(null), fakeJup());
      assert.equal(round.alerted, 1);
      assert.ok(sent[0]!.text.includes('Score:'), sent[0]!.text);
      assert.ok(!sent[0]!.text.includes('Price:'), 'the price did not move, so no price line may appear');
      assert.equal(store.list(7)[0]!.score, scoreToken(thin).score);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('newly reaching 70 alerts with the solid line', async () => {
    const { dir, store } = tmpStore();
    try {
      const strong = facts({
        tokenName: 'TwoStrangers',
        tokenSymbol: 'TWO',
        tokenMint: twoMint,
        priceUsd: 1.0,
        liquidityUsd: 10_000_000,
        volume24h: 1_000_000,
        priceChange24h: 0,
        buys24h: 500,
        sells24h: 500,
        fdv: 10_000_000,
      });
      assert.ok(scoreToken(strong).score >= 70, 'the fixture must actually score solid');
      store.add(7, twoMint, watched({ score: 69 }));
      const { sent, client } = fakeTelegram();
      const round = await pollWatchlistsOnce(store, client, fakeDexByMint({ [twoMint]: [strong] }), fakeRug(null), fakeJup());
      assert.equal(round.alerted, 1);
      assert.ok(sent[0]!.text.includes('solid territory'), sent[0]!.text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a token nobody can read is skipped and kept for next round', async () => {
    const { dir, store } = tmpStore();
    try {
      store.add(7, twoMint, watched());
      const { sent, client } = fakeTelegram();
      const notFound = await pollWatchlistsOnce(store, client, fakeDexByMint({}), fakeRug(null), fakeJup());
      assert.deepEqual(notFound, { checked: 1, alerted: 0 });
      const errored = await pollWatchlistsOnce(
        store,
        client,
        fakeDexByMint({}, new Error('Dexscreener answered 500')),
        fakeRug(null),
        fakeJup(),
      );
      assert.deepEqual(errored, { checked: 1, alerted: 0 }, 'the check ran and errored, so it counts as checked but never alerts');
      assert.equal(sent.length, 0);
      assert.equal(store.count(7), 1, 'an unreadable token stays watched');
      assert.equal(store.list(7)[0]!.priceUsd, 1.0, 'its baseline must not move');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a no-pool token still alerts on its Jupiter price moving', async () => {
    const { dir, store } = tmpStore();
    try {
      store.add(7, jmailMint, {
        name: jmailMint,
        symbol: '',
        priceUsd: 0.00000193,
        score: null,
        addedAt: '2026-12-11T06:00:00.000Z',
      });
      const { sent, client } = fakeTelegram();
      const round = await pollWatchlistsOnce(
        store,
        client,
        fakeDexByMint({}),
        fakeRug(null),
        fakeJup({ [jmailMint]: { price: 0.0000025, liquidity: 2000, createdAtMs: null, launchpad: 'pump.fun' } }),
      );
      assert.equal(round.alerted, 1);
      assert.ok(sent[0]!.text.includes('up 30%'), sent[0]!.text);
      assert.ok(!sent[0]!.text.includes('Score:'), 'a token with no pool has no score to move');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a failed alert send keeps the old baseline so the alert is retried', async () => {
    const { dir, store } = tmpStore();
    try {
      store.add(7, twoMint, watched());
      const jumped = facts({ tokenName: 'TwoStrangers', tokenSymbol: 'TWO', tokenMint: twoMint, priceUsd: 1.3 });
      const failing = fakeTelegram(true);
      const round1 = await pollWatchlistsOnce(store, failing.client, fakeDexByMint({ [twoMint]: [jumped] }), fakeRug(null), fakeJup());
      assert.deepEqual(round1, { checked: 1, alerted: 0 });
      assert.equal(store.list(7)[0]!.priceUsd, 1.0, 'the baseline must not move when the alert never went out');
      const { sent, client } = fakeTelegram();
      const round2 = await pollWatchlistsOnce(store, client, fakeDexByMint({ [twoMint]: [jumped] }), fakeRug(null), fakeJup());
      assert.equal(round2.alerted, 1, 'the same move must alert on the retry');
      assert.equal(sent.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an empty store checks nothing', async () => {
    const { dir, store } = tmpStore();
    try {
      const { client } = fakeTelegram();
      assert.deepEqual(
        await pollWatchlistsOnce(store, client, fakeDexByMint({}), fakeRug(null), fakeJup()),
        { checked: 0, alerted: 0 },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('handler /watch', () => {
  function tmpPaths(): { dir: string; statsPath: string; watchPath: string; store: WatchlistStore } {
    const dir = mkdtempSync(join(tmpdir(), 'radar-bot-watch-'));
    return { dir, statsPath: join(dir, 'stats.json'), watchPath: join(dir, 'watchlists.json'), store: new WatchlistStore(join(dir, 'watchlists.json')) };
  }

  function fakeTelegram(): { sent: { chatId: number; text: string }[]; client: TelegramClient } {
    const sent: { chatId: number; text: string }[] = [];
    const client = {
      sendMessage: async (chatId: number, text: string) => {
        sent.push({ chatId, text });
      },
    } as unknown as TelegramClient;
    return { sent, client };
  }

  function fakeDexByMint(byMint: Record<string, PairFacts[] | null>, err?: Error): DexscreenerClient {
    return {
      solanaPairs: async (address: string) => {
        if (err !== undefined) throw err;
        return byMint[address] ?? null;
      },
    } as unknown as DexscreenerClient;
  }

  function fakeRug(report: RugCheckFacts | null, err?: Error): RugCheckClient {
    return {
      getReport: async () => {
        if (err !== undefined) throw err;
        return report;
      },
    } as unknown as RugCheckClient;
  }

  function fakeJupBatch(infos: Record<string, JupiterTokenInfo | null>, err?: Error): JupiterClient {
    return {
      getPrice: async (mint: string) => {
        if (err !== undefined) throw err;
        return infos[mint]?.price ?? null;
      },
      getTokenInfo: async (mint: string) => {
        if (err !== undefined) throw err;
        return infos[mint] ?? null;
      },
      getTokenInfos: async (mints: string[]) => {
        if (err !== undefined) throw err;
        return new Map(mints.map((m) => [m, infos[m] ?? null] as const));
      },
    } as unknown as JupiterClient;
  }

  function update(text: string, updateId = 1): Parameters<typeof handleUpdate>[0] {
    return { update_id: updateId, message: { message_id: 1, chat: { id: 7, type: 'private' }, text } };
  }

  const twoMint = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump';
  const twoPair = 'HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo';
  const twoFacts = () =>
    facts({
      pairAddress: twoPair,
      dexId: 'pumpswap',
      tokenName: 'TwoStrangers',
      tokenSymbol: 'TWO',
      tokenMint: twoMint,
      priceUsd: 0.001412,
      liquidityUsd: 158_539,
    });

  it('/watch confirms, stores the token, and never counts on the counter', async () => {
    const { dir, statsPath, store } = tmpPaths();
    try {
      const { sent, client } = fakeTelegram();
      const expectedScore = scoreToken(twoFacts()).score;
      await handleUpdate(update(`/watch ${twoMint}`), client, fakeDexByMint({ [twoMint]: [twoFacts()] }), statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('👀 Watching TwoStrangers (TWO)'), sent[0]!.text);
      assert.ok(sent[0]!.text.includes(`score ${expectedScore}/100`), sent[0]!.text);
      assert.ok(sent[0]!.text.includes('20%'), sent[0]!.text);
      assert.equal(store.count(7), 1);
      assert.equal(store.list(7)[0]!.priceUsd, 0.001412);
      assert.equal(store.list(7)[0]!.score, expectedScore);
      assert.equal(readStats(statsPath).checks, 0, 'a watch must never count on the private counter');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/watch finds a mint pasted with words around it', async () => {
    const { dir, statsPath, store } = tmpPaths();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update(`/watch check this CA: ${twoMint}`), client, fakeDexByMint({ [twoMint]: [twoFacts()] }), statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('👀 Watching TwoStrangers (TWO)'), sent[0]!.text);
      assert.equal(store.count(7), 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/watch with no argument shows the usage line', async () => {
    const { dir, statsPath, store } = tmpPaths();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update('/watch'), client, fakeDexByMint({}), statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.text, WATCH_USAGE_TEXT);
      assert.equal(store.count(7), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('watching the same token twice says already watching', async () => {
    const { dir, statsPath, store } = tmpPaths();
    try {
      const { sent, client } = fakeTelegram();
      const dex = fakeDexByMint({ [twoMint]: [twoFacts()] });
      await handleUpdate(update(`/watch ${twoMint}`), client, dex, statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      await handleUpdate(update(`/watch ${twoMint}`), client, dex, statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('already watching'), sent[1]!.text);
      assert.equal(store.count(7), 1);
      assert.equal(readStats(statsPath).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/watch of a token nobody knows says so plainly and stores nothing', async () => {
    const { dir, statsPath, store } = tmpPaths();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update('/watch 11111111111111111111111111111111111111111111'), client, fakeDexByMint({}), statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes("couldn't find that token"), sent[0]!.text);
      assert.equal(store.count(7), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/watch of an EVM address gets the other-chain reply', async () => {
    const { dir, statsPath, store } = tmpPaths();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update('/watch 0x1234567890abcdef1234567890abcdef12345678'), client, fakeDexByMint({}), statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('another chain'), sent[0]!.text);
      assert.equal(store.count(7), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/watchlist is empty until something is watched, then lists it', async () => {
    const { dir, statsPath, store } = tmpPaths();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update('/watchlist'), client, fakeDexByMint({}), statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.text, WATCHLIST_EMPTY_TEXT);
      await handleUpdate(update(`/watch ${twoMint}`), client, fakeDexByMint({ [twoMint]: [twoFacts()] }), statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      await handleUpdate(update('/watchlist'), client, fakeDexByMint({}), statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 3);
      assert.ok(sent[2]!.text.includes('👀 Your watchlist'), sent[2]!.text);
      assert.ok(sent[2]!.text.includes('TwoStrangers (TWO)'), sent[2]!.text);
      assert.ok(sent[2]!.text.includes(twoMint), sent[2]!.text);
      assert.equal(readStats(statsPath).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/unwatch removes by mint, and again says it is not on the list', async () => {
    const { dir, statsPath, store } = tmpPaths();
    try {
      const { sent, client } = fakeTelegram();
      const dex = fakeDexByMint({ [twoMint]: [twoFacts()] });
      await handleUpdate(update(`/watch ${twoMint}`), client, dex, statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      await handleUpdate(update(`/unwatch ${twoMint}`), client, dex, statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('Stopped watching TwoStrangers (TWO)'), sent[1]!.text);
      assert.equal(store.count(7), 0);
      await handleUpdate(update(`/unwatch ${twoMint}`), client, dex, statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 3);
      assert.equal(sent[2]!.text, WATCH_NOT_ON_LIST_TEXT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/unwatch by pair address resolves to the watched token', async () => {
    const { dir, statsPath, store } = tmpPaths();
    try {
      const { sent, client } = fakeTelegram();
      const dex = fakeDexByMint({ [twoMint]: [twoFacts()], [twoPair]: [twoFacts()] });
      await handleUpdate(update(`/watch ${twoMint}`), client, dex, statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(store.count(7), 1);
      await handleUpdate(update(`/unwatch ${twoPair}`), client, dex, statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('Stopped watching TwoStrangers (TWO)'), sent[1]!.text);
      assert.equal(store.count(7), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the eleventh token in one chat is refused, and other chats are unaffected', async () => {
    const { dir, statsPath, store } = tmpPaths();
    try {
      for (let i = 0; i < MAX_WATCHED_PER_CHAT; i++) {
        store.add(7, `Mint${i}11111111111111111111111111111111`, {
          name: `Token ${i}`,
          symbol: `T${i}`,
          priceUsd: 1,
          score: 50,
          addedAt: '2026-12-11T06:00:00.000Z',
        });
      }
      const { sent, client } = fakeTelegram();
      await handleUpdate(update(`/watch ${twoMint}`), client, fakeDexByMint({ [twoMint]: [twoFacts()] }), statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('watchlist is full'), sent[0]!.text);
      assert.ok(sent[0]!.text.includes(`${MAX_WATCHED_PER_CHAT} tokens`), sent[0]!.text);
      assert.equal(store.count(7), MAX_WATCHED_PER_CHAT);
      // Another chat still has room.
      const other = { update_id: 2, message: { message_id: 2, chat: { id: 8, type: 'private' }, text: `/watch ${twoMint}` } };
      await handleUpdate(other, client, fakeDexByMint({ [twoMint]: [twoFacts()] }), statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('👀 Watching TwoStrangers (TWO)'), sent[1]!.text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/help mentions /watch, /unwatch and /watchlist', async () => {
    const { dir, statsPath, store } = tmpPaths();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update('/help'), client, fakeDexByMint({}), statsPath, fakeRug(null), fakeJupBatch({}), undefined, store);
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('/watch'), sent[0]!.text);
      assert.ok(sent[0]!.text.includes('/unwatch'), sent[0]!.text);
      assert.ok(sent[0]!.text.includes('/watchlist'), sent[0]!.text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('support', () => {
  function tmpStatsPath(): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'radar-bot-support-'));
    return { dir, path: join(dir, 'stats.json') };
  }

  function fakeTelegram(): { sent: { chatId: number; text: string }[]; client: TelegramClient } {
    const sent: { chatId: number; text: string }[] = [];
    const client = {
      sendMessage: async (chatId: number, text: string) => {
        sent.push({ chatId, text });
      },
    } as unknown as TelegramClient;
    return { sent, client };
  }

  function fakeDexEmpty(): DexscreenerClient {
    return { solanaPairs: async () => null } as unknown as DexscreenerClient;
  }

  function fakeDexError(): DexscreenerClient {
    return {
      solanaPairs: async () => {
        throw new Error('Dexscreener answered 500');
      },
    } as unknown as DexscreenerClient;
  }

  function fakeRug(): RugCheckClient {
    return { getReport: async () => null } as unknown as RugCheckClient;
  }

  function fakeJupInfo(): JupiterClient {
    return {
      getPrice: async () => null,
      getTokenInfo: async () => null,
    } as unknown as JupiterClient;
  }

  function update(text: string, updateId = 1): Parameters<typeof handleUpdate>[0] {
    return { update_id: updateId, message: { message_id: 1, chat: { id: 7, type: 'private' }, text } };
  }

  it('/support replies with the link to the maker', () => {
    assert.ok(SUPPORT_TEXT.includes(SUPPORT_LINK), SUPPORT_TEXT);
    assert.ok(SUPPORT_TEXT.includes('https://t.me/Olayemi05'), SUPPORT_TEXT);
    assert.ok(SUPPORT_TEXT.split('\n').length <= 5, 'the /support reply stays short');
  });

  it('the not-found reply carries the support line', () => {
    const text = notFoundMessage('SomeAddress11111111111111111111111111');
    assert.ok(text.includes(SUPPORT_LINE), text);
    assert.ok(text.includes('/support'), text);
    assert.ok(text.includes('t.me/Olayemi05'), text);
  });

  it('the fallback reply carries the support line', () => {
    const text = fallbackMessage('7tTKc4aSsiYzQVcusCrANqNwHd6nKXqQTc4pDp84pump', {
      jupiterPrice: 0.00000193,
      jupiterError: false,
      jupiterLiquidity: 1721,
      jupiterCreatedAtMs: Date.parse('2025-11-21T15:31:51Z'),
      jupiterLaunchpad: 'pump.fun',
      rugState: 'ok',
      riskScore: 1,
      riskNames: [],
      riskDanger: false,
      mintAuthorityLive: false,
      freezeAuthorityLive: false,
      topHolderPct: 4.2,
      holders: 17341,
    });
    assert.ok(text.includes(SUPPORT_LINE), text);
  });

  it('the /new failure reply carries the support line', () => {
    assert.ok(LAUNCHES_ERROR_TEXT.includes(SUPPORT_LINE), LAUNCHES_ERROR_TEXT);
  });

  it('a scored reply never carries the support line', () => {
    const f = facts();
    const text = checkMessage(f, scoreToken(f));
    assert.ok(!text.includes('/support'), 'a successful check must not point at support');
    assert.ok(!text.includes('t.me/Olayemi05'), 'a successful check must not carry the support link');
  });

  it('/support answers with the link and never counts on the check counter', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update('/support'), client, fakeDexEmpty(), path, fakeRug(), fakeJupInfo());
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.text, SUPPORT_TEXT);
      assert.equal(readStats(path).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unknown mint gets the not-found reply with the support line', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('7tTKc4aSsiYzQVcusCrANqNwHd6nKXqQTc4pDp84pump'),
        client,
        fakeDexEmpty(),
        path,
        fakeRug(),
        fakeJupInfo(),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes(SUPPORT_LINE), sent[1]!.text);
      assert.equal(readStats(path).checks, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a Dexscreener error reply carries the support line and does not count', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(
        update('7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump'),
        client,
        fakeDexError(),
        path,
        fakeRug(),
        fakeJupInfo(),
      );
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes("couldn't check that token just now"), sent[1]!.text);
      assert.ok(sent[1]!.text.includes(SUPPORT_LINE), sent[1]!.text);
      assert.equal(readStats(path).checks, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/help and /start mention /support', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update('/help'), client, fakeDexEmpty(), path, fakeRug(), fakeJupInfo());
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('/support'), sent[0]!.text);
      sent.length = 0;
      await handleUpdate(update('/start'), client, fakeDexEmpty(), path, fakeRug(), fakeJupInfo());
      assert.equal(sent.length, 1);
      assert.ok(sent[0]!.text.includes('/support'), sent[0]!.text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
