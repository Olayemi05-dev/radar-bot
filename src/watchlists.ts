// Per-chat watchlists: tokens a chat follows for price and score alerts.
//
// Storage is one local JSON file (watchlists.json) in the bot directory,
// git-ignored, never committed. Per chat id it keeps the mints followed,
// each with the name and symbol, the price and score last seen, and when
// it was added. No user ids, usernames or message text — a chat id and
// token data only. The file is the source of truth: every operation
// reads it fresh, so the command handler and the poller can never hold
// a stale copy of each other's changes. Watchlists survive bot restarts.
//
// This module never talks to the network and never imports the handler:
// the alert poller lives in handler.ts (it reuses checkToken), this file
// only decides what "changed enough to alert" means and keeps the lists.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** What the poller watches for: a price move of 20% either way. */
export const PRICE_ALERT_PCT = 20;
/** What the poller watches for: a score move of 10 points either way. */
export const SCORE_ALERT_POINTS = 10;
/** A score at or above this reads as solid. */
export const SOLID_SCORE = 70;
/** How many tokens one chat may follow. */
export const MAX_WATCHED_PER_CHAT = 10;
/** How often the poller re-checks every watched token, in milliseconds. */
export const WATCHLIST_POLL_INTERVAL_MS = 300_000;

/** One token on one chat's watchlist, with the last values the poller saw. */
export interface WatchedToken {
  /** Token name when the check knew it; the mint itself when it didn't. */
  name: string;
  /** Token symbol, or '' when the check didn't know it. */
  symbol: string;
  /** Last seen price in USD, or null when no source reported one. */
  priceUsd: number | null;
  /** Last seen 0–100 score, or null when the token has no pool to score. */
  score: number | null;
  /** ISO timestamp of when the token was added to the watchlist. */
  addedAt: string;
}

/** All watchlists: chat id -> mint -> watched token. */
export type Watchlists = Record<string, Record<string, WatchedToken>>;

/** Absolute path of the watchlists file in the bot directory (next to src/). */
export function defaultWatchlistsPath(): string {
  return fileURLToPath(new URL('../watchlists.json', import.meta.url));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isValidToken(value: unknown): value is WatchedToken {
  if (typeof value !== 'object' || value === null) return false;
  const t = value as Record<string, unknown>;
  return (
    typeof t.name === 'string' &&
    typeof t.symbol === 'string' &&
    (t.priceUsd === null || isFiniteNumber(t.priceUsd)) &&
    (t.score === null || (isFiniteNumber(t.score) && t.score >= 0 && t.score <= 100)) &&
    typeof t.addedAt === 'string'
  );
}

function isValidWatchlists(value: unknown): value is Watchlists {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const [chatId, tokens] of Object.entries(value as Record<string, unknown>)) {
    if (typeof chatId !== 'string') return false;
    if (typeof tokens !== 'object' || tokens === null || Array.isArray(tokens)) return false;
    for (const token of Object.values(tokens as Record<string, unknown>)) {
      if (!isValidToken(token)) return false;
    }
  }
  return true;
}

/** Read all watchlists. A missing or unreadable file means nobody watches anything yet. */
export function loadWatchlists(path: string = defaultWatchlistsPath()): Watchlists {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    return isValidWatchlists(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Persist all watchlists. Writes to a temp file and renames it, so a
 * crash mid-write never leaves a half-written watchlists file.
 */
export function saveWatchlists(data: Watchlists, path: string = defaultWatchlistsPath()): void {
  const tmpPath = `${path}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
  renameSync(tmpPath, path);
}

/** One entry of a chat's watchlist, with its mint attached. */
export interface WatchedEntry extends WatchedToken {
  mint: string;
}

/**
 * One chat's watchlist, backed by the JSON file. Every method reads the
 * file fresh, so the handler and the poller always see each other's
 * changes, and every write is a synchronous read-modify-write that
 * cannot interleave with another one.
 */
export class WatchlistStore {
  private readonly path: string;

  constructor(path: string = defaultWatchlistsPath()) {
    this.path = path;
  }

  /** Everything every chat follows. */
  all(): Watchlists {
    return loadWatchlists(this.path);
  }

  /** What one chat follows, in the order the tokens were added. */
  list(chatId: number): WatchedEntry[] {
    const tokens = loadWatchlists(this.path)[String(chatId)] ?? {};
    return Object.entries(tokens).map(([mint, token]) => ({ mint, ...token }));
  }

  /** How many tokens one chat follows. */
  count(chatId: number): number {
    return this.list(chatId).length;
  }

  /** Whether one chat already follows this mint. */
  has(chatId: number, mint: string): boolean {
    const tokens = loadWatchlists(this.path)[String(chatId)] ?? {};
    return tokens[mint] !== undefined;
  }

  /**
   * Follow a token in one chat. Returns 'added', 'duplicate' (already
   * followed — nothing changes), or 'full' (the chat already follows
   * MAX_WATCHED_PER_CHAT tokens).
   */
  add(chatId: number, mint: string, token: WatchedToken): 'added' | 'duplicate' | 'full' {
    const data = loadWatchlists(this.path);
    const key = String(chatId);
    const tokens = data[key] ?? {};
    if (tokens[mint] !== undefined) return 'duplicate';
    if (Object.keys(tokens).length >= MAX_WATCHED_PER_CHAT) return 'full';
    tokens[mint] = token;
    data[key] = tokens;
    saveWatchlists(data, this.path);
    return 'added';
  }

  /** Stop following a token in one chat. Returns the removed token, or null when it wasn't followed. */
  remove(chatId: number, mint: string): WatchedToken | null {
    const data = loadWatchlists(this.path);
    const key = String(chatId);
    const tokens = data[key];
    if (tokens === undefined || tokens[mint] === undefined) return null;
    const removed = tokens[mint];
    delete tokens[mint];
    if (Object.keys(tokens).length === 0) delete data[key];
    saveWatchlists(data, this.path);
    return removed;
  }

  /**
   * Refresh the last-seen price, score, name or symbol for one followed
   * token. False when the token isn't followed. Only the fields given
   * are changed; the rest (including addedAt) are kept.
   */
  updateSeen(
    chatId: number,
    mint: string,
    patch: Partial<Pick<WatchedToken, 'name' | 'symbol' | 'priceUsd' | 'score'>>,
  ): boolean {
    const data = loadWatchlists(this.path);
    const key = String(chatId);
    const tokens = data[key];
    if (tokens === undefined || tokens[mint] === undefined) return false;
    tokens[mint] = { ...tokens[mint], ...patch };
    saveWatchlists(data, this.path);
    return true;
  }
}

/** One thing about a watched token that is worth telling its chat about. */
export type WatchAlertReason =
  | { kind: 'price'; pct: number; from: number; to: number }
  | { kind: 'score'; from: number; to: number }
  | { kind: 'solid'; score: number };

/**
 * What, if anything, is worth alerting on when a watched token is
 * re-checked: a price move of at least PRICE_ALERT_PCT per cent either
 * way, a score move of at least SCORE_ALERT_POINTS either way, or a
 * score newly reaching SOLID_SCORE. Boundaries count (>=). A token with
 * no price to compare, or no score to compare, simply skips that test —
 * it never alerts on a number it does not have.
 */
export function alertReasons(
  last: Pick<WatchedToken, 'priceUsd' | 'score'>,
  current: { priceUsd: number | null; score: number | null },
): WatchAlertReason[] {
  const reasons: WatchAlertReason[] = [];
  if (last.priceUsd !== null && last.priceUsd > 0 && current.priceUsd !== null && current.priceUsd > 0) {
    // Rounded to a tenth of a per cent: without this, a true 20% move
    // on small prices reads as 19.9999999% in floating point and the
    // boundary would never fire.
    const pct = Math.round(((current.priceUsd - last.priceUsd) / last.priceUsd) * 1000) / 10;
    if (pct >= PRICE_ALERT_PCT || pct <= -PRICE_ALERT_PCT) {
      reasons.push({ kind: 'price', pct, from: last.priceUsd, to: current.priceUsd });
    }
  }
  if (last.score !== null && current.score !== null) {
    if (Math.abs(current.score - last.score) >= SCORE_ALERT_POINTS) {
      reasons.push({ kind: 'score', from: last.score, to: current.score });
    }
    if (last.score < SOLID_SCORE && current.score >= SOLID_SCORE) {
      reasons.push({ kind: 'solid', score: current.score });
    }
  }
  return reasons;
}
