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

/** One inline button: `run` is the command it runs, without the slash ("sell <mint>"; Telegram allows 64 bytes). */
export interface TgButton { text: string; run: string }
export interface TgReply {
  text: string;
  /** inline buttons under the message, row by row */
  buttons?: TgButton[][];
  /** fixed keyboard at the bottom of the chat, row by row (labels set with `shortcut`) */
  keyboard?: string[][];
}
export type CommandHandler = (args: string[], chatId: number) => Promise<string | TgReply>;

interface TgMessage { message_id?: number; date: number; text?: string; chat: { id: number } }
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; data?: string; message?: { chat: { id: number } } };
}

/**
 * Minimal Telegram Bot API client (long polling, no webhook -> no inbound port).
 * Only chat IDs in the allowlist can run commands or receive alerts.
 */
export class TelegramBot {
  private readonly queue: { chatId: number; text: string; markup?: object; tries?: number; since?: number }[] = [];
  private sending = false;
  private offset = 0;
  private polling = false;
  private readonly commands = new Map<string, CommandHandler>();
  private readonly shortcuts = new Map<string, string>();
  private readonly asks = new Map<number, { until: number; handler: (text: string) => Promise<string | TgReply> }>();
  private readonly fetchFn: typeof fetch;
  private readonly startedAt = Math.floor(Date.now() / 1000);
  private abort: AbortController | null = null;

  constructor(private readonly o: TelegramOptions) {
    this.fetchFn = o.fetchFn ?? fetch;
  }

  command(name: string, handler: CommandHandler) {
    this.commands.set(name.replace(/^\//, ""), handler);
  }

  /** A label of the fixed keyboard and the command it runs. */
  shortcut(label: string, run: string) {
    this.shortcuts.set(label, run);
  }

  /**
   * The next plain message of this chat is a SECRET answer (a password): it goes to `handler` only and is deleted from
   * the chat. Any command, or `ttlMs` passing, cancels the question.
   */
  askSecret(chatId: number, ttlMs: number, handler: (text: string) => Promise<string | TgReply>) {
    this.asks.set(chatId, { until: Date.now() + ttlMs, handler });
  }

  /** The list Telegram shows when the user types "/". Not essential, so a failure is only logged. */
  async setMenu(commands: { command: string; description: string }[]) {
    await this.api("setMyCommands", { commands }).catch((err) => this.o.log?.warn({ err: (err as Error).message }, "telegram setMyCommands failed"));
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
          await this.api("sendMessage", { chat_id: m.chatId, text: m.text, parse_mode: "HTML", disable_web_page_preview: true, ...(m.markup ? { reply_markup: m.markup } : {}) });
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
  async handleUpdate(u: TgUpdate): Promise<string | null> {
    this.offset = Math.max(this.offset, u.update_id + 1);
    if (u.callback_query) return this.handleButton(u.callback_query);
    const msg = u.message;
    if (!msg?.text) return null;
    const chatId = msg.chat.id, allowed = this.o.allowedChatIds.includes(chatId);
    if (msg.date < this.startedAt - 5) return null; // ignore backlog from before start
    const run = msg.text.startsWith("/") ? msg.text : allowed ? this.shortcuts.get(msg.text.trim()) : undefined;
    if (run === undefined) {
      const ask = allowed ? this.asks.get(chatId) : undefined;
      if (!ask) return null;
      this.asks.delete(chatId);
      const deleted = msg.message_id === undefined ? false : await this.api("deleteMessage", { chat_id: chatId, message_id: msg.message_id }).then(() => true, () => false);
      const late = Date.now() > ask.until;
      return this.answer(chatId, async () => {
        const r = late ? "⌛ Waktunya habis. Ulangi dari awal." : await ask.handler(msg.text!.trim());
        if (deleted) return r;
        const warn = "\n\n⚠️ Pesan password-mu gagal kuhapus. Hapus sendiri dari chat ini.";
        return typeof r === "string" ? r + warn : { ...r, text: r.text + warn };
      });
    }
    if (!allowed) {
      this.o.log?.warn({ chatId }, "telegram command from non-allowlisted chat ignored (add to TELEGRAM_ALLOWED_CHAT_IDS if this is you)");
      return null;
    }
    return this.run(run, chatId);
  }

  private async handleButton(q: NonNullable<TgUpdate["callback_query"]>): Promise<string | null> {
    const chatId = q.message?.chat.id;
    const ok = chatId !== undefined && this.o.allowedChatIds.includes(chatId);
    // Stops the loading mark on the button. A press the bot answers late is refused by Telegram, which does not matter.
    void this.api("answerCallbackQuery", { callback_query_id: q.id }).catch(() => null);
    if (!ok || !q.data) return null;
    return this.run(q.data, chatId);
  }

  private run(line: string, chatId: number): Promise<string> {
    this.asks.delete(chatId);
    const [rawCmd, ...args] = line.trim().split(/\s+/);
    const h = this.commands.get(rawCmd!.replace(/^\//, "").split("@")[0]!.toLowerCase());
    return this.answer(chatId, async () => (h ? h(args, chatId) : `Unknown command. Try /help`));
  }

  private async answer(chatId: number, f: () => Promise<string | TgReply>): Promise<string> {
    let r: string | TgReply;
    try {
      r = await f();
    } catch (err) {
      r = `Error: ${escapeHtml((err as Error).message)}`;
    }
    const { text, buttons, keyboard }: TgReply = typeof r === "string" ? { text: r } : r;
    const markup = buttons ? { inline_keyboard: buttons.map((row) => row.map((x) => ({ text: x.text, callback_data: x.run }))) }
      : keyboard ? { keyboard: keyboard.map((row) => row.map((x) => ({ text: x }))), resize_keyboard: true, is_persistent: true } : undefined;
    this.queue.push({ chatId, text, ...(markup ? { markup } : {}) });
    void this.flush();
    return text;
  }

  async startPolling() {
    if (this.polling) return;
    this.polling = true;
    let attempt = 0;
    // Button presses carry no time of their own, so those waiting from before the start are dropped: nobody expects an
    // old "sell everything" to run now.
    let backlog = true;
    while (this.polling) {
      this.abort = new AbortController();
      try {
        const updates = await this.api<TgUpdate[]>("getUpdates", { offset: this.offset, timeout: backlog ? 0 : 25, allowed_updates: ["message", "callback_query"] }, AbortSignal.any([this.abort.signal, AbortSignal.timeout(35_000)]));
        attempt = 0;
        for (const u of updates) {
          if (backlog && u.callback_query) this.offset = Math.max(this.offset, u.update_id + 1);
          else await this.handleUpdate(u);
        }
        if (updates.length < 100) backlog = false;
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
