// Unit tests for the scorer and the message formatter. Run with: node --test test/
// Fixtures use the same shapes Dexscreener returns (see test/smoke.ts for a
// live check against the real API).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DexscreenerClient,
  DexscreenerError,
  isMintAddress,
  pairFacts,
  parseDexscreenerUrl,
  type DexPair,
  type PairFacts,
} from '../src/dexscreener.ts';
import { handleUpdate, noteCheck } from '../src/handler.ts';
import { scoreToken, verdictFor } from '../src/score.ts';
import { readStats, recordCheck } from '../src/stats.ts';
import { TelegramClient, TelegramError } from '../src/telegram.ts';
import { CHECKING_TEXT, checkMessage, nonSolanaMessage, notFoundMessage, socialsLines, tradesLine } from '../src/verdict.ts';

function facts(over: Partial<PairFacts> = {}): PairFacts {
  return {
    pairAddress: 'pair',
    dexId: 'raydium',
    url: 'https://dexscreener.com/solana/pair',
    tokenName: 'Test Token',
    tokenSymbol: 'TEST',
    tokenMint: 'TestMintAddress11111111111111111111111111',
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
    const dex = new DexscreenerClient(hangingFetch(), 50);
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
      bestSolanaPair: async () => {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return result;
      },
    } as unknown as DexscreenerClient;
  }

  function update(text: string, updateId = 1): Parameters<typeof handleUpdate>[0] {
    return { update_id: updateId, message: { message_id: 1, chat: { id: 7, type: 'private' }, text } };
  }

  it('sends the checking note before the verdict for a pasted mint', async () => {
    const { dir, path } = tmpStatsPath();
    try {
      const { sent, client } = fakeTelegram();
      await handleUpdate(update('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'), client, fakeDex(facts()), path);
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
      await handleUpdate(update('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'), client, fakeDex(null), path);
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
});
