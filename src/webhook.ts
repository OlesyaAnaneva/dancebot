import { timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import type TelegramBot from 'node-telegram-bot-api';
import { isTelegramId } from './utils/telegramIdentity';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMessage(value: unknown): boolean {
  if (!isObject(value) || !isObject(value.chat)) return false;
  if (!Number.isSafeInteger(value.chat.id) || typeof value.chat.type !== 'string') return false;
  if (value.text !== undefined && typeof value.text !== 'string') return false;
  return value.contact === undefined ||
    (isObject(value.contact) && typeof value.contact.phone_number === 'string');
}

function isUpdate(value: unknown): value is TelegramBot.Update {
  if (!isObject(value) || !Number.isSafeInteger(value.update_id) || Number(value.update_id) < 0) return false;
  if (value.message !== undefined) return isMessage(value.message) && value.callback_query === undefined;
  if (value.callback_query === undefined) return true;
  const query = value.callback_query;
  return isObject(query) && typeof query.id === 'string' &&
    isObject(query.from) && isTelegramId(query.from.id) &&
    (query.data === undefined || (typeof query.data === 'string' && Buffer.byteLength(query.data) <= 64)) &&
    (query.message === undefined || isMessage(query.message));
}

export function createWebhookHandler(secret: string, handleUpdate: (update: TelegramBot.Update) => Promise<void>) {
  const expected = Buffer.from(secret);
  const processing = new Map<number, Promise<void>>();
  const processed = new Set<number>();

  const authenticate: RequestHandler = (req, res, next) => {
    const actual = Buffer.from(req.get('X-Telegram-Bot-Api-Secret-Token') || '');
    if (!expected.length || actual.length !== expected.length || !timingSafeEqual(expected, actual)) {
      res.sendStatus(403);
      return;
    }
    if (!req.is('application/json')) {
      res.sendStatus(415);
      return;
    }
    next();
  };

  const receive: RequestHandler = async (req, res) => {
    const update: unknown = req.body;
    if (!isUpdate(update)) {
      res.sendStatus(400);
      return;
    }
    if (processed.has(update.update_id)) {
      res.json({ ok: true });
      return;
    }
    let pending = processing.get(update.update_id);
    if (!pending) {
      pending = Promise.resolve().then(() => handleUpdate(update)).then(() => {
        processed.add(update.update_id);
        if (processed.size > 4096) processed.delete(processed.values().next().value!);
      }).finally(() => processing.delete(update.update_id));
      processing.set(update.update_id, pending);
    }
    try {
      await pending;
      res.json({ ok: true });
    } catch {
      console.error('Telegram update failed');
      res.sendStatus(500);
    }
  };
  return { authenticate, receive };
}
