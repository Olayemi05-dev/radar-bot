// Config for Radar Bot: environment variables only, never a hardcoded token.
//
// Required:
//   TELEGRAM_BOT_TOKEN        the bot token from @BotFather
//
// Optional:
//   WATCH_INTERVAL_SECONDS    seconds between watch checks (default 300)
//   WATCH_ENABLED             "true" to turn watch mode on (default "false")
//   WATCH_CHAT_ID             chat id watch alerts go to (user id, or a group id starting with -)
//   WATCH_MINTS               comma-separated Solana mint addresses to watch
//   WATCH_MIN_SCORE           alert when a watched token scores at least this (default 70)

export interface Config {
  botToken: string;
  watchIntervalSeconds: number;
  watchEnabled: boolean;
  watchChatId: string;
  watchMints: string[];
  watchMinScore: number;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function envMints(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Read the config from the environment. Throws when the bot token is missing. */
export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const botToken = (env.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (botToken === '') {
    throw new Error(
      'TELEGRAM_BOT_TOKEN is not set. Copy .env.example to .env and paste the token ' +
        'you get from @BotFather on Telegram.',
    );
  }
  const watchEnabled = (env.WATCH_ENABLED ?? 'false').trim().toLowerCase() === 'true';
  return {
    botToken,
    watchIntervalSeconds: Math.max(30, envInt('WATCH_INTERVAL_SECONDS', 300)),
    watchEnabled,
    watchChatId: (env.WATCH_CHAT_ID ?? '').trim(),
    watchMints: envMints(env.WATCH_MINTS),
    watchMinScore: Math.min(100, Math.max(0, envInt('WATCH_MIN_SCORE', 70))),
  };
}
