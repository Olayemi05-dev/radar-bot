// Newest launches: Dexscreener's token-profiles feed.
//
// Endpoint used (public, no key needed):
//   GET https://api.dexscreener.com/token-profiles/latest/v1
//       the newest token profiles, newest first, across chains.
//       Each profile carries chainId and tokenAddress.
//
// Honest limit: this lists the newest tokens WITH a Dexscreener profile,
// not literally every new pump.fun token. The bot says so in the feed
// and in the README — never claim full coverage.
//
// The older path without /v1 (/token-profiles/latest) 404s — do not use
// it. The pump.fun frontend API is Cloudflare-blocked from this machine —
// do not use it either.

import { isMintAddress } from './dexscreener.ts';

const API_BASE = 'https://api.dexscreener.com';
const CACHE_TTL_MS = 60_000;
const MIN_GAP_MS = 300;
/** A profiles request that takes longer than this is abandoned, not waited on forever. */
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
/** Wait this long before the one retry after a timeout or network failure. */
const RETRY_DELAY_MS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The Solana token addresses in a token-profiles/latest/v1 reply, newest
 * first, deduplicated. Non-Solana profiles and malformed entries are
 * skipped, never errored — one bad entry must not kill the feed.
 */
export function parseLatestProfiles(data: unknown): string[] {
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of data) {
    if (!isRecord(entry)) continue;
    if (entry.chainId !== 'solana') continue;
    const address = entry.tokenAddress;
    if (typeof address !== 'string' || !isMintAddress(address)) continue;
    if (seen.has(address)) continue;
    seen.add(address);
    out.push(address);
  }
  return out;
}

export class LaunchesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LaunchesError';
  }
}

export class LaunchesClient {
  private cache: { at: number; addresses: string[] } | null = null;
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

  /**
   * One profiles request. Throws the raw fetch error on a timeout or
   * network failure (those are retry cases); throws a LaunchesError on a
   * bad status or a non-JSON reply (those are real answers, not retries).
   */
  private async fetchProfilesOnce(): Promise<unknown> {
    await this.throttle();
    const res = await this.fetchImpl(`${API_BASE}/token-profiles/latest/v1`, {
      headers: { accept: 'application/json' },
      // A stalled profiles request must fail fast: without this the
      // bot can sit on /new forever while the user waits for a reply.
      signal: AbortSignal.timeout(this.fetchTimeoutMs),
    });
    if (!res.ok) {
      throw new LaunchesError(`Dexscreener answered ${res.status} for the newest launches`);
    }
    try {
      return await res.json();
    } catch {
      throw new LaunchesError('Dexscreener answered with something that is not JSON');
    }
  }

  /**
   * The newest Solana token addresses with a Dexscreener profile, newest
   * first, up to `count`. The whole list is cached for 60 seconds, so a
   * second /new within a minute reuses it and never touches the network.
   * A timeout or network failure is retried ONCE after a short wait — one
   * slow moment must not blank the whole feed. A bad status, a non-JSON
   * reply, or a 200 with no usable profiles is a real answer, not a retry
   * case. Throws a LaunchesError when Dexscreener doesn't answer — the
   * caller answers with one honest line instead of a feed.
   */
  async getLatestSolana(count = 5): Promise<string[]> {
    if (this.cache !== null && Date.now() - this.cache.at < CACHE_TTL_MS) {
      return this.cache.addresses.slice(0, count);
    }
    let lastFetchError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      }
      try {
        const addresses = parseLatestProfiles(await this.fetchProfilesOnce());
        this.cache = { at: Date.now(), addresses };
        return addresses.slice(0, count);
      } catch (err) {
        if (err instanceof LaunchesError) throw err;
        lastFetchError = err;
      }
    }
    if (lastFetchError instanceof Error && lastFetchError.name === 'AbortError') {
      throw new LaunchesError(`Dexscreener did not answer within ${this.fetchTimeoutMs / 1000}s`);
    }
    throw new LaunchesError(
      `could not reach Dexscreener: ${lastFetchError instanceof Error ? lastFetchError.message : String(lastFetchError)}`,
    );
  }
}
