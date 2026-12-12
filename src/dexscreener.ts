// Dexscreener client: the bot's market data source.
//
// Endpoints used (public, no key needed):
//   GET https://api.dexscreener.com/latest/dex/tokens/<mint>
//       every pair that trades a token, across chains; we keep the Solana ones.
//   GET https://api.dexscreener.com/latest/dex/pairs/solana/<pairAddress>
//       one pair. Used when a pasted address turns out to be a pair address
//       rather than a mint — the pair's base token is the mint to check.
//
// Rate limits: Dexscreener's public API allows about 300 requests a minute.
// The bot stays far under that: responses are cached for 60 seconds per input,
// and requests are spaced at least 300 ms apart. A cache hit never touches
// the network.
//
// What Dexscreener does NOT tell us: who holds the token, whether the
// mint or freeze authority is still live, or a token's all-time high and
// launch market cap — ATH and Launch MC are not in the public API at all,
// so the bot never shows them and never invents them. The score and the
// README say so plainly.

const API_BASE = 'https://api.dexscreener.com';
const CACHE_TTL_MS = 60_000;
const MIN_GAP_MS = 300;
/** A Dexscreener request that takes longer than this is abandoned, not waited on forever. */
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
/** Wait this long before the one retry after a timeout or network failure. */
const RETRY_DELAY_MS = 2_000;

/** One trading pair, in the shape Dexscreener returns it. */
export interface DexPair {
  chainId: string;
  dexId: string;
  url: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  quoteToken: { address: string; name: string; symbol: string };
  priceUsd?: string;
  txns?: { m5?: { buys: number; sells: number }; h1?: { buys: number; sells: number }; h6?: { buys: number; sells: number }; h24?: { buys: number; sells: number } };
  volume?: { m5?: number; h1?: number; h6?: number; h24?: number };
  priceChange?: { m5?: number; h1?: number; h6?: number; h24?: number };
  liquidity?: { usd?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  info?: {
    websites?: { url: string; label?: string }[];
    socials?: { type: string; url: string }[];
  };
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
  tokenMint: string;
  /** What the pair is priced in — needed to spot a pool quoted in a token nobody trades against. */
  quoteSymbol: string;
  quoteMint: string;
  priceUsd: number | null;
  liquidityUsd: number;
  volume24h: number;
  volume6h: number | null;
  volume1h: number | null;
  volume5m: number | null;
  priceChange24h: number | null;
  priceChange6h: number | null;
  priceChange1h: number | null;
  buys24h: number;
  sells24h: number;
  fdv: number | null;
  marketCap: number | null;
  pairAgeDays: number | null;
  /** Milliseconds since epoch, from pairCreatedAt; null when Dexscreener omits it. */
  pairCreatedAtMs: number | null;
  /** First website Dexscreener lists for the token, or null. */
  websiteUrl: string | null;
  /** The token's X (Twitter) link from Dexscreener's socials, or null. */
  twitterUrl: string | null;
}

const DAY_MS = 86_400_000;

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A finite number, or null when the field is missing or not a number. Never invented. */
function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The token's X (Twitter) link from a pair's info.socials, or null. */
export function twitterFromSocials(socials: { type: string; url: string }[] | undefined): string | null {
  if (!Array.isArray(socials)) return null;
  for (const s of socials) {
    if (typeof s?.url !== 'string' || s.url === '') continue;
    if (s.type === 'twitter' || /^(https?:\/\/)?(www\.)?(twitter\.com|x\.com)\//i.test(s.url)) {
      return s.url;
    }
  }
  return null;
}

/** Reduce a raw pair to the facts the scorer reads. Missing numbers become null or 0, never invented. */
export function pairFacts(pair: DexPair, nowMs: number = Date.now()): PairFacts {
  const priceUsd = pair.priceUsd !== undefined ? Number.parseFloat(pair.priceUsd) : Number.NaN;
  const createdAt = pair.pairCreatedAt;
  const websites = Array.isArray(pair.info?.websites) ? pair.info!.websites! : [];
  const firstWebsite = websites.find((w) => typeof w?.url === 'string' && w.url !== '');
  return {
    pairAddress: pair.pairAddress,
    dexId: pair.dexId,
    url: pair.url,
    tokenName: pair.baseToken.name,
    tokenSymbol: pair.baseToken.symbol,
    tokenMint: pair.baseToken.address,
    quoteSymbol: pair.quoteToken.symbol,
    quoteMint: pair.quoteToken.address,
    priceUsd: Number.isFinite(priceUsd) ? priceUsd : null,
    liquidityUsd: num(pair.liquidity?.usd, 0),
    volume24h: num(pair.volume?.h24, 0),
    volume6h: numOrNull(pair.volume?.h6),
    volume1h: numOrNull(pair.volume?.h1),
    volume5m: numOrNull(pair.volume?.m5),
    priceChange24h: numOrNull(pair.priceChange?.h24),
    priceChange6h: numOrNull(pair.priceChange?.h6),
    priceChange1h: numOrNull(pair.priceChange?.h1),
    buys24h: num(pair.txns?.h24?.buys, 0),
    sells24h: num(pair.txns?.h24?.sells, 0),
    fdv: typeof pair.fdv === 'number' && Number.isFinite(pair.fdv) ? pair.fdv : null,
    marketCap: typeof pair.marketCap === 'number' && Number.isFinite(pair.marketCap) ? pair.marketCap : null,
    pairAgeDays:
      typeof createdAt === 'number' && Number.isFinite(createdAt)
        ? Math.max(0, Math.floor((nowMs - createdAt) / DAY_MS))
        : null,
    pairCreatedAtMs: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : null,
    websiteUrl: firstWebsite !== undefined ? firstWebsite.url : null,
    twitterUrl: twitterFromSocials(pair.info?.socials),
  };
}

/** A Solana mint or pair address: base58, 32 to 44 characters. The two look identical. */
export function isMintAddress(text: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text.trim());
}

/** An EVM-style address: 0x followed by 40 hex characters, as Ethereum and PulseChain use. */
export function isEvmAddress(text: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(text.trim());
}

/**
 * Parse a Dexscreener pair URL: https://dexscreener.com/<chain>/<pairAddress>.
 * Tolerates http, a trailing slash, and a query string or fragment.
 * Returns null when the text is not a Dexscreener URL.
 */
export function parseDexscreenerUrl(text: string): { chain: string; address: string } | null {
  const match = text
    .trim()
    .match(/^https?:\/\/dexscreener\.com\/([^/?#\s]+)\/([^/?#\s]+)\/?(?:[?#].*)?$/i);
  if (match === null) return null;
  const chain = match[1]!.toLowerCase();
  const address = match[2]!;
  // A Solana address (base58) or an EVM address (0x + 40 hex) — either is a
  // real Dexscreener pair address. Anything else is not a link to a pair.
  if (!isMintAddress(address) && !isEvmAddress(address)) return null;
  return { chain, address };
}

export class DexscreenerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DexscreenerError';
  }
}

export class DexscreenerClient {
  private cache = new Map<string, { at: number; facts: PairFacts[] | null }>();
  private lastCallAt = 0;
  private fetchImpl: typeof fetch;
  private fetchTimeoutMs: number;
  private retryDelayMs: number;

  constructor(
    fetchImpl: typeof fetch = fetch,
    fetchTimeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
    retryDelayMs: number = RETRY_DELAY_MS,
  ) {
    this.fetchImpl = fetchImpl;
    this.fetchTimeoutMs = fetchTimeoutMs;
    this.retryDelayMs = retryDelayMs;
  }

  /** Wait until at least MIN_GAP_MS have passed since the last request. */
  private async throttle(): Promise<void> {
    const wait = MIN_GAP_MS - (Date.now() - this.lastCallAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastCallAt = Date.now();
  }

  private async getJson(url: string): Promise<unknown> {
    // One retry after a timeout or network failure: this machine's network
    // blips for a second at a time, and a single blip used to turn a good
    // check into the error reply. An HTTP error or a non-JSON body is a
    // real answer from Dexscreener, not a blip, so those are not retried.
    let res: Response | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      }
      await this.throttle();
      try {
        res = await this.fetchImpl(url, {
          headers: { accept: 'application/json' },
          // A stalled Dexscreener connection must fail fast: without this the
          // bot can sit on one check forever while the user waits for a reply.
          signal: AbortSignal.timeout(this.fetchTimeoutMs),
        });
        break;
      } catch (err) {
        if (attempt === 1) {
          if (err instanceof Error && err.name === 'AbortError') {
            throw new DexscreenerError(`Dexscreener did not answer within ${this.fetchTimeoutMs / 1000}s`);
          }
          throw new DexscreenerError(`could not reach Dexscreener: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    if (res === undefined) throw new DexscreenerError('could not reach Dexscreener');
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
   * Every Solana pair for an address, biggest liquidity first. A mint and
   * a pair address look identical, so this tries the address as a mint
   * first (every pair that trades the token), and when Dexscreener knows
   * no pair for it as a mint, tries it as a pair address and returns that
   * pair alone. Returns null when neither works. Results are cached for
   * 60 seconds per input.
   */
  async solanaPairs(address: string): Promise<PairFacts[] | null> {
    const key = address.trim();
    const hit = this.cache.get(key);
    if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) return hit.facts;

    const data = await this.getJson(`${API_BASE}/latest/dex/tokens/${encodeURIComponent(key)}`);
    if (!isRecord(data) || (data.pairs !== null && !Array.isArray(data.pairs))) {
      throw new DexscreenerError('Dexscreener answered in a shape this bot does not understand');
    }
    // Dexscreener returns pairs: null (not []) when it knows nothing.
    const pairs = ((data.pairs as DexPair[] | null) ?? []).filter((p) => p.chainId === 'solana');
    if (pairs.length > 0) {
      pairs.sort((a, b) => num(b.liquidity?.usd, 0) - num(a.liquidity?.usd, 0));
      const facts = pairs.map((p) => pairFacts(p));
      this.cache.set(key, { at: Date.now(), facts });
      return facts;
    }

    // Not a mint (or a mint with no Solana pair yet) — maybe a pair address.
    const pairData = await this.getJson(`${API_BASE}/latest/dex/pairs/solana/${encodeURIComponent(key)}`);
    if (!isRecord(pairData) || (pairData.pairs !== null && !Array.isArray(pairData.pairs))) {
      throw new DexscreenerError('Dexscreener answered in a shape this bot does not understand');
    }
    const pairList = (pairData.pairs as DexPair[] | null) ?? [];
    if (pairList.length === 0 || pairList[0]!.chainId !== 'solana') {
      this.cache.set(key, { at: Date.now(), facts: null });
      return null;
    }
    const facts = [pairFacts(pairList[0]!)];
    this.cache.set(key, { at: Date.now(), facts });
    return facts;
  }

  /**
   * The best Solana pair for an address: the one with the most liquidity.
   * Same resolution as solanaPairs, just the first of the list.
   */
  async bestSolanaPair(address: string): Promise<PairFacts | null> {
    const pairs = await this.solanaPairs(address);
    return pairs === null || pairs.length === 0 ? null : pairs[0]!;
  }
}

/** Mints a pair can be priced in that the bot trusts for a fallback price. */
const TRUSTED_QUOTE_MINTS = new Set([
  'So11111111111111111111111111111111111111112', // Wrapped SOL
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
]);
const TRUSTED_QUOTE_SYMBOLS = new Set(['SOL', 'WSOL', 'USDC', 'USDT', 'DAI', 'USD']);

/** A pair priced in SOL or a stablecoin — a price the bot can trust for a fallback. */
export function isSolOrStableQuote(pair: PairFacts): boolean {
  return (
    TRUSTED_QUOTE_MINTS.has(pair.quoteMint) || TRUSTED_QUOTE_SYMBOLS.has(pair.quoteSymbol.toUpperCase())
  );
}

/**
 * Pick the pair to score and show, given the pairs sorted biggest-first
 * and an independent price (Jupiter) when one is known.
 *
 * The biggest pool is the default — but a pool priced in a token nobody
 * trades against can price the token nonsense-high (TWO's biggest pool
 * was TWO/MM on Meteora at $6.78 while the real price was ~$0.00141).
 * When the reference price and the biggest pool's price disagree by more
 * than 2x either way, fall back to the biggest pool priced in SOL or a
 * stablecoin. When there is no reference price, no price on the pool, or
 * no trusted-quoted pool at all, the biggest pool stands.
 */
export function pickPair(pairs: PairFacts[], referencePriceUsd: number | null): PairFacts {
  const biggest = pairs[0]!;
  if (referencePriceUsd === null || referencePriceUsd <= 0) return biggest;
  if (biggest.priceUsd === null || biggest.priceUsd <= 0) return biggest;
  const ratio = biggest.priceUsd / referencePriceUsd;
  if (ratio >= 0.5 && ratio <= 2) return biggest;
  // Wild disagreement: the biggest pool's price cannot be trusted.
  for (const pair of pairs) {
    if (isSolOrStableQuote(pair)) return pair;
  }
  return biggest;
}
