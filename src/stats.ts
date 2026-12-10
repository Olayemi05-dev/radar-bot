// Private check counter: how many token checks the bot has done.
//
// Private by design: this is ONE number plus the time of the last check.
// No user ids, no chat ids, no usernames, no token addresses, no message
// text — nothing that could identify anyone or anything is stored here.
// The file lives next to the bot on this machine only (stats.json) and is
// git-ignored, so it is never pushed to GitHub and never sent to any user.
// The owner reads the count from the bot log ("radar-bot: check #N done").
//
// The counter starts at 0 when it is first created. Earlier checks were
// never logged and cannot be recovered.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface CheckStats {
  checks: number;
  lastCheckAt: string | null;
}

const EMPTY_STATS: CheckStats = { checks: 0, lastCheckAt: null };

/** Absolute path of the stats file in the bot directory (next to src/). */
export function defaultStatsPath(): string {
  return fileURLToPath(new URL('../stats.json', import.meta.url));
}

function isValidStats(value: unknown): value is CheckStats {
  if (typeof value !== 'object' || value === null) return false;
  const stats = value as Record<string, unknown>;
  return (
    typeof stats.checks === 'number' &&
    Number.isInteger(stats.checks) &&
    stats.checks >= 0 &&
    (stats.lastCheckAt === null || typeof stats.lastCheckAt === 'string')
  );
}

/** Read the counter. Missing or unreadable file means zero checks so far. */
export function readStats(path: string = defaultStatsPath()): CheckStats {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    return isValidStats(parsed) ? parsed : { ...EMPTY_STATS };
  } catch {
    return { ...EMPTY_STATS };
  }
}

/**
 * Record one completed check and persist the new total. Writes to a temp
 * file and renames it, so a crash mid-write never leaves a half-written
 * stats file. Returns the new totals.
 */
export function recordCheck(path: string = defaultStatsPath()): CheckStats {
  const stats = readStats(path);
  const next: CheckStats = {
    checks: stats.checks + 1,
    lastCheckAt: new Date().toISOString(),
  };
  const tmpPath = `${path}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
  renameSync(tmpPath, path);
  return next;
}
