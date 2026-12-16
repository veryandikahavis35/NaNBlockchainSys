import { escapeHtml } from "./format.ts";

export interface TelegramOptions {
  token: string;
  allowedChatIds: number[];
  fetchFn?: typeof fetch;
  log?: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
  /** Min ms between messages (Telegram allows ~1 msg/s per chat). */
  minIntervalMs?: number;
  /** First wait before a failed message is sent again (doubles up to 30 s). */
  retryMs?: number;
  /** A message that still cannot be sent after this long is dropped (default 30 min). */
  giveUpMs?: number;
}

export type CommandHandler = (args: string[], chatId: number) => Promise<string>;

/**
 * Minimal Telegram Bot API client (long polling, no webhook -> no inbound port).
 * Only chat IDs in the allowlist can run commands or receive alerts.
 */
export class TelegramBot {
  private readonly queue: { chatId: number; text: string; tries?: number; since?: number }[] = [];
  private sending = false;
  private offset = 0;
  private polling = false;
  private readonly commands = new Map<string, CommandHandler>();
  private readonly fetchFn: typeof fetch;
  private readonly startedAt = Math.floor(Date.now() / 1000);
  private abort: AbortController | null = null;

  constructor(private readonly o: TelegramOptions) {
    this.fetchFn = o.fetchFn ?? fetch;
  }

  command(name: string, handler: CommandHandler) {
    this.commands.set(name.replace(/^\//, ""), handler);
  }

  private async api<T>(method: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const res = await this.fetchFn(`https://api.telegram.org/bot${this.o.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(15_000),
    });
    const json = (await res.json()) as { ok: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } };
    if (!json.ok) {
      const err = new Error(`telegram ${method}: ${json.description ?? res.status}`) as Error & { retryAfter?: number; rejected?: boolean };
      const code = json.error_code ?? res.status;
      err.rejected = code >= 400 && code < 500 && code !== 429; // Telegram refuses this message: sending it again will not help
      if (json.parameters?.retry_after) err.retryAfter = json.parameters.retry_after;
      throw err;
    }
    return json.result as T;
  }

  /** Queue a message to every allowlisted chat. */
  broadcast(text: string) {
    for (const chatId of this.o.allowedChatIds) this.queue.push({ chatId, text });
    void this.flush();
  }

  private async flush() {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.queue.length) {
        const m = this.queue[0]!;
        try {
          await this.api("sendMessage", { chat_id: m.chatId, text: m.text, parse_mode: "HTML", disable_web_page_preview: true });
          this.queue.shift();
        } catch (err) {
          const retryAfter = (err as { retryAfter?: number }).retryAfter;
          if (retryAfter) {
            await new Promise((r) => setTimeout(r, retryAfter * 1000));
            continue;
          }
          // A lost connection must not lose the message. The order is kept, so a later message waits for this one.
          m.tries = (m.tries ?? 0) + 1;
          m.since ??= Date.now();
          const gone = (err as { rejected?: boolean }).rejected || Date.now() - m.since >= (this.o.giveUpMs ?? 1_800_000);
          if (!gone) {
            if (m.tries === 1) this.o.log?.warn({ err: (err as Error).message }, "telegram send failed; will retry");
            await new Promise((r) => setTimeout(r, Math.min(30_000, (this.o.retryMs ?? 500) * 2 ** Math.min(m.tries! - 1, 10))));
            continue;
          }
          this.o.log?.warn({ err: (err as Error).message, tries: m.tries }, "telegram send failed; dropping message");
          this.queue.shift();
        }
        await new Promise((r) => setTimeout(r, this.o.minIntervalMs ?? 1100));
      }
    } finally {
      this.sending = false;
    }
  }

  /** Handles one update. Exposed for tests. Returns the reply text, if any. */
  async handleUpdate(u: { update_id: number; message?: { date: number; text?: string; chat: { id: number } } }): Promise<string | null> {
    this.offset = Math.max(this.offset, u.update_id + 1);
    const msg = u.message;
    if (!msg?.text?.startsWith("/")) return null;
    if (msg.date < this.startedAt - 5) return null; // ignore backlog from before start
    if (!this.o.allowedChatIds.includes(msg.chat.id)) {
      this.o.log?.warn({ chatId: msg.chat.id }, "telegram command from non-allowlisted chat ignored (add to TELEGRAM_ALLOWED_CHAT_IDS if this is you)");
      return null;
    }
    const [rawCmd, ...args] = msg.text.trim().split(/\s+/);
    const cmd = rawCmd!.slice(1).split("@")[0]!.toLowerCase();
    const h = this.commands.get(cmd);
    let reply: string;
    try {
      reply = h ? await h(args, msg.chat.id) : `Unknown command. Try /help`;
    } catch (err) {
      reply = `Error: ${escapeHtml((err as Error).message)}`;
    }
    this.queue.push({ chatId: msg.chat.id, text: reply });
    void this.flush();
    return reply;
  }

  async startPolling() {
    if (this.polling) return;
    this.polling = true;
    let attempt = 0;
    while (this.polling) {
      this.abort = new AbortController();
      try {
        const updates = await this.api<any[]>("getUpdates", { offset: this.offset, timeout: 25, allowed_updates: ["message"] }, AbortSignal.any([this.abort.signal, AbortSignal.timeout(35_000)]));
        attempt = 0;
        for (const u of updates) await this.handleUpdate(u);
      } catch (err) {
        if (!this.polling) break;
        attempt++;
        this.o.log?.warn({ err: (err as Error).message }, "telegram polling error");
        await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))));
      }
    }
  }

  stop() {
    this.polling = false;
    this.abort?.abort();
  }
}
