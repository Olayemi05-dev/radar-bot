// Watch mode: poll a list of Solana mints and alert when one looks good.
//
// OFF by default. It only runs when WATCH_ENABLED=true, WATCH_CHAT_ID is set
// and WATCH_MINTS lists at least one mint address.
//
// How it works: every WATCH_INTERVAL_SECONDS (default 300) the poller fetches
// each watched mint's best Solana pair from Dexscreener and scores it. It
// alerts the configured chat when a token scores at least WATCH_MIN_SCORE
// (default 70) and either has never been alerted, or its score moved by 10
// or more since the last alert. Scores live in memory only — restart the bot
// and it forgets what it already alerted.
//
// NOTE: Dexscreener's public API has no "newest pairs" feed (the
// /token-profiles/latest and /token-boosts/latest endpoints 404), so watch
// mode watches a list you choose instead of discovering launches itself.
// The list can be any mint people are talking about.

import type { DexscreenerClient } from './dexscreener.ts';
import { scoreToken } from './score.ts';
import type { TelegramClient } from './telegram.ts';
import { checkMessage } from './verdict.ts';

export interface WatchSettings {
  enabled: boolean;
  chatId: string;
  mints: string[];
  minScore: number;
  intervalSeconds: number;
}

const ALERT_JUMP = 10;

/** One watch run: check every mint, alert on the ones that clear the bar. */
export async function watchOnce(
  dex: DexscreenerClient,
  tg: TelegramClient,
  settings: WatchSettings,
  seen: Map<string, number>,
): Promise<string[]> {
  const alerted: string[] = [];
  for (const mint of settings.mints) {
    let facts;
    try {
      facts = await dex.bestSolanaPair(mint);
    } catch {
      continue; // a failed fetch skips this mint this round, it is retried next round
    }
    if (facts === null) continue;
    const result = scoreToken(facts);
    if (result.score < settings.minScore) {
      seen.set(mint, result.score);
      continue;
    }
    const last = seen.get(mint);
    if (last === undefined || Math.abs(result.score - last) >= ALERT_JUMP) {
      const text = `🔔 Radar Bot watch alert\n\n${checkMessage(facts, result)}`;
      try {
        await tg.sendMessage(Number(settings.chatId), text);
        alerted.push(mint);
      } catch {
        // keep the old score so the alert is retried next round
        continue;
      }
    }
    seen.set(mint, result.score);
  }
  return alerted;
}

/** Start the watch interval. Returns the timer, or null when watch mode is off. */
export function startWatch(
  dex: DexscreenerClient,
  tg: TelegramClient,
  settings: WatchSettings,
): NodeJS.Timeout | null {
  if (!settings.enabled) return null;
  if (settings.chatId === '' || settings.mints.length === 0) {
    console.log('radar-bot: watch mode is on but WATCH_CHAT_ID or WATCH_MINTS is empty, so it will not run');
    return null;
  }
  const seen = new Map<string, number>();
  console.log(
    `radar-bot: watch mode on, ${settings.mints.length} mint${settings.mints.length === 1 ? '' : 's'}, ` +
      `alerts to ${settings.chatId} when score >= ${settings.minScore}, every ${settings.intervalSeconds}s`,
  );
  const timer = setInterval(() => {
    void watchOnce(dex, tg, settings, seen).catch((err: unknown) => {
      console.error(`radar-bot: watch round failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, settings.intervalSeconds * 1000);
  timer.unref();
  return timer;
}
