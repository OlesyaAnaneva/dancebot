import type TelegramBot from 'node-telegram-bot-api';

export function isTelegramId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

export function isPrivateChat(chat?: TelegramBot.Chat, sender?: TelegramBot.User): boolean {
  return chat?.type === 'private' && isTelegramId(sender?.id) && chat.id === sender.id && !sender.is_bot;
}
