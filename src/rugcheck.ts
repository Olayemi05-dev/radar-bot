// RugCheck client: the bot's risk source.
//
// Endpoint used (public, no key needed):
//   GET https://api.rugcheck.xyz/v1/tokens/<mint>/report
//       a risk report for a Solana token: a 0-100 risk gauge, the risks
//       found, mint/freeze authority, the biggest holders, and the
//       liquidity-locked state of each market that trades the token.
//
// What the numbers mean, so the bot never misreads them: RugCheck's raw
// `score` is a RISK score (higher = riskier), and `score_normalised` is
// the 0-100 gauge to show. A token RugCheck has never seen returns 404 —
// that is "no report", not an error, and the bot says so plainly.
//
// One wrinkle, found while testing live: the report's top-level
// `lpLockedPct` came back null while the pair's own market reported a
// real number. So LP-locked is read from the CHECKED pair's own market
// (markets[].lp.lpLockedPct), never from the top level, and "not listed"
// when that market reports nothing. Never blend two endpoints into one
// number.
//
// Rate limits: RugCheck does not publish one, so the bot keeps its own
// spacing (300ms) and treats a 429 as "risk check unavailable", never
// as a crash. Responses are cached for 60 seconds per mint. A cache hit
// never touches the network.

const API_BASE = 'https://api.rugcheck.xyz/v1';
const CACHE_TTL_MS = 60_000;
const MIN_GAP_MS = 300;
/** A RugCheck request that takes longer than this is abandoned, not waited on forever. */
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

/** One risk RugCheck found on the token. */
export interface RugCheckRisk {
  name: string;
  level: string;
}

/** One market that trades the token, with its own liquidity-locked state. */
export interface RugCheckMarket {
  pairAddress: string;
  lpLockedPct: number | null;
}

/**
 * The risk facts the bot reads, pulled out of a RugCheck report.
 * Missing numbers become null, never invented. Authority is three-way:
 * true = an authority address is still live, false = explicitly revoked
 * (RugCheck returns null), null = the report does not say.
 */
export interface RugCheckFacts {
  mint: string;
  /** score_normalised, the 0-100 risk gauge. Null when RugCheck omits it. */
  riskScore: number | null;
  risks: RugCheckRisk[];
  mintAuthorityLive: boolean | null;
  freezeAuthorityLive: boolean | null;
  /** Share of supply the single biggest holder owns, in per cent. */
  topHolderPct: number | null;
  /** Total holder count, when RugCheck reports it. */
  holders: number | null;
  markets: RugCheckMarket[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A finite number, or null when the field is missing or not a number. Never invented. */
function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Authority state from a RugCheck field: a string address means the
 * authority is still live, null means explicitly revoked, anything else
 * (missing, wrong shape) means unknown.
 */
function authorityLive(value: unknown): boolean | null {
  if (value === null) return false;
  if (typeof value === 'string' && value !== '') return true;
  return null;
}

/** The liquidity-locked percentage for one market, from its own `lp` block (or a top-level field). */
function marketLpLockedPct(market: Record<string, unknown>): number | null {
  const lp = market.lp;
  if (isRecord(lp)) {
    const pct = numOrNull(lp.lpLockedPct);
    if (pct !== null) return pct;
  }
  return numOrNull(market.lpLockedPct);
}

/** The pair address of one market, from whichever field RugCheck used. */
function marketPairAddress(market: Record<string, unknown>): string | null {
  for (const key of ['pubkey', 'pairAddress', 'address']) {
    const value = market[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

/**
 * Reduce a raw RugCheck report to the facts the bot reads. The top-level
 * lpLockedPct is deliberately ignored (it came back null while the pair's
 * own market reported a real number) — LP-locked is read per market.
 */
export function parseRugCheckReport(data: unknown, mint: string): RugCheckFacts {
  if (!isRecord(data)) {
    return {
      mint,
      riskScore: null,
      risks: [],
      mintAuthorityLive: null,
      freezeAuthorityLive: null,
      topHolderPct: null,
      holders: null,
      markets: [],
    };
  }
  const risks: RugCheckRisk[] = [];
  if (Array.isArray(data.risks)) {
    for (const r of data.risks) {
      if (!isRecord(r) || typeof r.name !== 'string' || r.name === '') continue;
      risks.push({ name: r.name, level: typeof r.level === 'string' ? r.level : 'warn' });
    }
  }
  // topHolders is biggest first; the single biggest holder is what the bot
  // reports. Take the max, so an unsorted list still reads correctly.
  let topHolderPct: number | null = null;
  if (Array.isArray(data.topHolders)) {
    for (const h of data.topHolders) {
      if (!isRecord(h)) continue;
      const pct = numOrNull(h.pct);
      if (pct !== null && (topHolderPct === null || pct > topHolderPct)) topHolderPct = pct;
    }
  }
  const markets: RugCheckMarket[] = [];
  if (Array.isArray(data.markets)) {
    for (const m of data.markets) {
      if (!isRecord(m)) continue;
      const pairAddress = marketPairAddress(m);
      if (pairAddress === null) continue;
      markets.push({ pairAddress, lpLockedPct: marketLpLockedPct(m) });
    }
  }
  return {
    mint,
    riskScore: numOrNull(data.score_normalised),
    risks,
    mintAuthorityLive: authorityLive(data.mintAuthority),
    freezeAuthorityLive: authorityLive(data.freezeAuthority),
    topHolderPct,
    holders: numOrNull(data.totalHolders),
    markets,
  };
}

/** The liquidity-locked percentage for the checked pair's own market, or null when that market reports nothing. */
export function lpLockedFor(report: RugCheckFacts, pairAddress: string): number | null {
  const market = report.markets.find((m) => m.pairAddress === pairAddress);
  return market === undefined ? null : market.lpLockedPct;
}

export class RugCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RugCheckError';
  }
}

export class RugCheckClient {
  private cache = new Map<string, { at: number; facts: RugCheckFacts | null }>();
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
   * The risk report for a mint, or null when RugCheck has never seen the
   * token (404). Anything else — a timeout, a 429, a bad shape — throws a
   * RugCheckError, and the caller answers without the risk block instead
   * of failing the whole check. Results are cached for 60 seconds.
   */
  async getReport(mint: string): Promise<RugCheckFacts | null> {
    const key = mint.trim();
    const hit = this.cache.get(key);
    if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) return hit.facts;

    await this.throttle();
    let res: Response;
    try {
      res = await this.fetchImpl(`${API_BASE}/tokens/${encodeURIComponent(key)}/report`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.fetchTimeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new RugCheckError(`RugCheck did not answer within ${this.fetchTimeoutMs / 1000}s`);
      }
      throw new RugCheckError(`could not reach RugCheck: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status === 404) {
      this.cache.set(key, { at: Date.now(), facts: null });
      return null;
    }
    if (!res.ok) {
      throw new RugCheckError(`RugCheck answered ${res.status}`);
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new RugCheckError('RugCheck answered with something that is not JSON');
    }
    const facts = parseRugCheckReport(data, key);
    this.cache.set(key, { at: Date.now(), facts });
    return facts;
  }
}
