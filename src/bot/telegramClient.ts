import { setTimeout as delay } from 'node:timers/promises';
import type TelegramBot from 'node-telegram-bot-api';

type ApiResponse<T> = { ok: true; result: T } | { ok: false; error_code?: number; parameters?: { retry_after?: number } };

class TelegramApiError extends Error {
  constructor(method: string, readonly status?: number, readonly retryAfter?: number) {
    super(status ? `Telegram ${method} failed (${status})` : `Telegram ${method} failed`);
  }
}

export class TelegramClient {
  constructor(private readonly token: string) {}

  private async request<T>(method: string, fields: object, timeout = 12_000): Promise<T> {
    let response: Response;
    let payload: ApiResponse<T>;
    try {
      response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      });
      payload = await response.json() as ApiResponse<T>;
    } catch {
      throw new TelegramApiError(method);
    }
    if (response.ok && payload?.ok === true) return payload.result;
    const failure = payload?.ok === false ? payload : undefined;
    throw new TelegramApiError(method, failure?.error_code ?? response.status, failure?.parameters?.retry_after);
  }

  sendMessage(chatId: number | string, text: string, options?: TelegramBot.SendMessageOptions) {
    return this.request<TelegramBot.Message>('sendMessage', { ...options, chat_id: chatId, text });
  }

  answerCallbackQuery(id: string, options?: Omit<TelegramBot.AnswerCallbackQueryOptions, 'callback_query_id'>) {
    return this.request<boolean>('answerCallbackQuery', { ...options, callback_query_id: id });
  }

  editMessageText(text: string, options: TelegramBot.EditMessageTextOptions) {
    return this.request<TelegramBot.Message | boolean>('editMessageText', { ...options, text });
  }

  editMessageReplyMarkup(markup: TelegramBot.InlineKeyboardMarkup, options: TelegramBot.EditMessageReplyMarkupOptions) {
    return this.request<TelegramBot.Message | boolean>('editMessageReplyMarkup', { ...options, reply_markup: markup });
  }

  setWebhook(url: string, secret: string) {
    return this.request<boolean>('setWebhook', {
      url, secret_token: secret, allowed_updates: ['message', 'callback_query'], max_connections: 1,
    });
  }

  async poll(handleUpdate: (update: TelegramBot.Update) => Promise<void>): Promise<void> {
    let offset: number | undefined;
    for (;;) {
      try {
        const updates = await this.request<TelegramBot.Update[]>('getUpdates', {
          offset, timeout: 25, allowed_updates: ['message', 'callback_query'],
        }, 35_000);
        for (const update of updates) {
          await handleUpdate(update);
          offset = update.update_id + 1;
        }
      } catch (error) {
        console.error(error instanceof TelegramApiError ? error.message : 'Telegram update failed');
        await delay(2000);
      }
    }
  }
}
