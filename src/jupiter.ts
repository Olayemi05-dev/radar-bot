// Jupiter client: the bot's second price source.
//
// Endpoint used (public, no key needed):
//   GET https://api.jup.ag/price/v3?ids=<mint>
//       a live USD price for a Solana token.
//
// Why a second price at all: Dexscreener prices one pool at a time, and
// the bot picks the biggest pool — which can be a pool priced in a token
// nobody trades against, and then the price it shows is nonsense. Jupiter
// is the cross-check: when its price and the picked pool's price disagree
// wildly, the bot falls back to the biggest pool priced in SOL or a
// stablecoin instead of trusting the biggest pool blindly.
//
// Rate limits: keyless access is 0.5 requests a second (30 a minute),
// far above what this bot ever does — but the client still spaces its own
// requests 2 seconds apart, so it never trips the limit. A token with no
// reliable price is simply left out of the reply (null), not errored.
// Responses are cached for 60 seconds per mint. A cache hit never touches
// the network.

const API_BASE = 'https://api.jup.ag';
const CACHE_TTL_MS = 60_000;
/** Keyless Jupiter allows 0.5 requests a second: never call faster than this. */
const MIN_GAP_MS = 2_000;
/** A Jupiter request that takes longer than this is abandoned, not waited on forever. */
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A finite number, or null when the field is missing or not a number. Never invented. */
function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Pull the USD price for one mint out of a Jupiter price/v3 reply. The
 * live shape is a flat map keyed by mint, each entry carrying `usdPrice`:
 * { "<mint>": { usdPrice: <number>, priceChange24h: <number>, ... } }.
 * A `{ data: { ... } }` wrapper and a `price` field are tolerated too.
 * Returns null when Jupiter lists no price for the mint — that is "no
 * price", not an error.
 */
export function parseJupiterPrice(data: unknown, mint: string): number | null {
  if (!isRecord(data)) return null;
  const root = isRecord(data.data) ? data.data : data;
  const entry = root[mint];
  if (!isRecord(entry)) return null;
  const price = numOrNull(entry.usdPrice) ?? numOrNull(entry.price);
  return price !== null && price > 0 ? price : null;
}

export class JupiterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JupiterError';
  }
}

export class JupiterClient {
  private cache = new Map<string, { at: number; price: number | null }>();
  private lastCallAt = 0;
  private fetchImpl: typeof fetch;
  private fetchTimeoutMs: number;

  constructor(fetchImpl: typeof fetch = fetch, fetchTimeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS) {
    this.fetchImpl = fetchImpl;
    this.fetchTimeoutMs = fetchTimeoutMs;
  }

  /** Wait until at least MIN_GAP_MS have passed since the last request. */
  private async throttle(): Promise<void> {
    const wait = MIN_GAP_MS - (Date.now() - this.lastCallAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastCallAt = Date.now();
  }

  /**
   * The live USD price for a mint, or null when Jupiter lists no price
   * for it. A timeout, a 429 or any other failure throws a JupiterError,
   * and the caller answers without the second price instead of failing
   * the whole check. Results are cached for 60 seconds.
   */
  async getPrice(mint: string): Promise<number | null> {
    const key = mint.trim();
    const hit = this.cache.get(key);
    if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) return hit.price;

    await this.throttle();
    let res: Response;
    try {
      res = await this.fetchImpl(`${API_BASE}/price/v3?ids=${encodeURIComponent(key)}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.fetchTimeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new JupiterError(`Jupiter did not answer within ${this.fetchTimeoutMs / 1000}s`);
      }
      throw new JupiterError(`could not reach Jupiter: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      throw new JupiterError(`Jupiter answered ${res.status}`);
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new JupiterError('Jupiter answered with something that is not JSON');
    }
    const price = parseJupiterPrice(data, key);
    this.cache.set(key, { at: Date.now(), price });
    return price;
  }
}
