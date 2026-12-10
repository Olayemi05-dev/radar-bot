// Telegram Bot API client: long polling (getUpdates) and sending messages.
// No libraries — plain fetch against https://api.telegram.org.
//
// The bot token is never logged. On a 401 the client throws a plain error
// so the bot fails fast at startup instead of polling forever with a bad token.

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number; type: string };
    text?: string;
  };
}

export class TelegramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramError';
  }
}

interface ApiResponse {
  ok: boolean;
  description?: string;
  result?: unknown;
}

export class TelegramClient {
  private base: string;
  private fetchImpl: typeof fetch;

  constructor(botToken: string, fetchImpl: typeof fetch = fetch) {
    this.base = `https://api.telegram.org/bot${botToken}`;
    this.fetchImpl = fetchImpl;
  }

  private async call(method: string, body: Record<string, unknown>): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new TelegramError(`could not reach Telegram: ${err instanceof Error ? err.message : String(err)}`);
    }
    let data: ApiResponse;
    try {
      data = (await res.json()) as ApiResponse;
    } catch {
      throw new TelegramError(`Telegram answered ${res.status} with something that is not JSON`);
    }
    if (!data.ok) {
      const detail = data.description ?? `HTTP ${res.status}`;
      if (res.status === 401) throw new TelegramError(`Telegram rejected the bot token (401): ${detail}`);
      throw new TelegramError(`Telegram error on ${method}: ${detail}`);
    }
    return data.result;
  }

  /** Check the token works and learn the bot's username. Throws on a bad token. */
  async getMe(): Promise<{ id: number; username?: string }> {
    const result = (await this.call('getMe', {})) as { id: number; username?: string };
    return result;
  }

  /** One long-poll batch of updates. `timeout` is seconds the server may wait. */
  async getUpdates(offset: number, timeoutSeconds: number): Promise<TelegramUpdate[]> {
    const result = (await this.call('getUpdates', {
      offset,
      timeout: timeoutSeconds,
      allowed_updates: ['message'],
    })) as TelegramUpdate[];
    return Array.isArray(result) ? result : [];
  }

  /** Send a plain-text message. Telegram caps messages at 4096 characters. */
  async sendMessage(chatId: number, text: string): Promise<void> {
    const safe = text.length > 4096 ? `${text.slice(0, 4093)}...` : text;
    await this.call('sendMessage', { chat_id: chatId, text: safe });
  }
}
