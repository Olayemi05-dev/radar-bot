// Dexscreener client: the bot's only live data source.
//
// Endpoints used (public, no key needed):
//   GET https://api.dexscreener.com/latest/dex/tokens/<mint>
//       every pair that trades a token, across chains; we keep the Solana ones.
//   GET https://api.dexscreener.com/latest/dex/pairs/solana/<pairAddress>
//       one pair, used by the watch poller when it already knows the pair.
//
// Rate limits: Dexscreener's public API allows about 300 requests a minute.
// The bot stays far under that: responses are cached for 60 seconds per mint,
// and requests are spaced at least 300 ms apart. A cache hit never touches
// the network.
//
// What Dexscreener does NOT tell us: who holds the token, and whether the
// mint or freeze authority is still live. Those need on-chain data and are
// out of scope for this version — the score and the README say so plainly.

const API_BASE = 'https://api.dexscreener.com';
const CACHE_TTL_MS = 60_000;
const MIN_GAP_MS = 300;

/** One trading pair, in the shape Dexscreener returns it. */
export interface DexPair {
  chainId: string;
  dexId: string;
  url: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  quoteToken: { address: string; name: string; symbol: string };
  priceUsd?: string;
  txns?: { h24?: { buys: number; sells: number } };
  volume?: { h24?: number };
  priceChange?: { h24?: number };
  liquidity?: { usd?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
}

interface TokensResponse {
  schemaVersion?: string;
  pairs?: DexPair[] | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The fields the scorer needs, pulled out of a Dexscreener pair. */
export interface PairFacts {
  pairAddress: string;
  dexId: string;
  url: string;
  tokenName: string;
  tokenSymbol: string;
  priceUsd: number | null;
  liquidityUsd: number;
  volume24h: number;
  priceChange24h: number | null;
  buys24h: number;
  sells24h: number;
  fdv: number | null;
  marketCap: number | null;
  pairAgeDays: number | null;
}

const DAY_MS = 86_400_000;

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Reduce a raw pair to the facts the scorer reads. Missing numbers become null or 0, never invented. */
export function pairFacts(pair: DexPair, nowMs: number = Date.now()): PairFacts {
  const priceUsd = pair.priceUsd !== undefined ? Number.parseFloat(pair.priceUsd) : Number.NaN;
  const createdAt = pair.pairCreatedAt;
  return {
    pairAddress: pair.pairAddress,
    dexId: pair.dexId,
    url: pair.url,
    tokenName: pair.baseToken.name,
    tokenSymbol: pair.baseToken.symbol,
    priceUsd: Number.isFinite(priceUsd) ? priceUsd : null,
    liquidityUsd: num(pair.liquidity?.usd, 0),
    volume24h: num(pair.volume?.h24, 0),
    priceChange24h:
      typeof pair.priceChange?.h24 === 'number' && Number.isFinite(pair.priceChange.h24)
        ? pair.priceChange.h24
        : null,
    buys24h: num(pair.txns?.h24?.buys, 0),
    sells24h: num(pair.txns?.h24?.sells, 0),
    fdv: typeof pair.fdv === 'number' && Number.isFinite(pair.fdv) ? pair.fdv : null,
    marketCap: typeof pair.marketCap === 'number' && Number.isFinite(pair.marketCap) ? pair.marketCap : null,
    pairAgeDays:
      typeof createdAt === 'number' && Number.isFinite(createdAt)
        ? Math.max(0, Math.floor((nowMs - createdAt) / DAY_MS))
        : null,
  };
}

/** A Solana mint address: base58, 32 to 44 characters. */
export function isMintAddress(text: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text.trim());
}

export class DexscreenerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DexscreenerError';
  }
}

export class DexscreenerClient {
  private cache = new Map<string, { at: number; facts: PairFacts | null }>();
  private lastCallAt = 0;
  private fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
  }

  /** Wait until at least MIN_GAP_MS have passed since the last request. */
  private async throttle(): Promise<void> {
    const wait = MIN_GAP_MS - (Date.now() - this.lastCallAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastCallAt = Date.now();
  }

  private async getJson(url: string): Promise<unknown> {
    await this.throttle();
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers: { accept: 'application/json' } });
    } catch (err) {
      throw new DexscreenerError(`could not reach Dexscreener: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      throw new DexscreenerError(`Dexscreener answered ${res.status} for ${url}`);
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new DexscreenerError('Dexscreener answered with something that is not JSON');
    }
    return data;
  }

  /**
   * The best Solana pair for a mint: the one with the most liquidity.
   * Returns null when Dexscreener knows no Solana pair for the mint.
   * Results are cached for 60 seconds per mint.
   */
  async bestSolanaPair(mint: string): Promise<PairFacts | null> {
    const key = mint.trim();
    const hit = this.cache.get(key);
    if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) return hit.facts;

    const data = await this.getJson(`${API_BASE}/latest/dex/tokens/${encodeURIComponent(key)}`);
    if (!isRecord(data) || !Array.isArray(data.pairs)) {
      throw new DexscreenerError('Dexscreener answered in a shape this bot does not understand');
    }
    const pairs = (data.pairs as DexPair[]).filter((p) => p.chainId === 'solana');
    if (pairs.length === 0) {
      this.cache.set(key, { at: Date.now(), facts: null });
      return null;
    }
    pairs.sort((a, b) => num(b.liquidity?.usd, 0) - num(a.liquidity?.usd, 0));
    const facts = pairFacts(pairs[0]!);
    this.cache.set(key, { at: Date.now(), facts });
    return facts;
  }
}
