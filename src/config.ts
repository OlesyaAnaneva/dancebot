import dotenv from 'dotenv';
import { isTelegramId } from './utils/telegramIdentity';
dotenv.config();

// Контактные данные Ани
export const ANNA_INFO = {
  name: 'Анна Карелина',
  phone: process.env.ANNA_PHONE_NUMBER || '+79156732891',
  telegram: '@anv_karelina',
  telegramGroup: '@avkarelina',
  instagram: '@anv_karelina',
  description: 'Профессиональная танцовщица, преподаватель High Heels',
};

// Информация о студии
export const STUDIO_INFO = {
  name: 'Let\'s dance',
  address: 'ул. Максима Горького, 17/129',
  floor: '2 этаж',
  location: {
    latitude: 52.719397,
    longitude: 41.453504
  },
  rules: {
    important: 'Заклейте подошву туфель тканевым пластырем или черным тейпом, чтобы не оставлять следы на полу',
    cleaning: 'Если следы остались — не беда! Влажными салфетками удаляем после занятия 😉'
  }
};

export const config = {
  token: process.env.TELEGRAM_BOT_TOKEN || '',
  mode: process.env.BOT_MODE || (process.env.NODE_ENV === 'production' ? 'webhook' : 'polling'),
  webhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET || '',
  supabaseUrl: process.env.SUPABASE_URL || '',
  supabaseKey: process.env.SUPABASE_KEY || '',
  anna: ANNA_INFO,
  studio: STUDIO_INFO,
  annaTelegramId: process.env.ADMIN_CHAT_ID || '',
};

export function validateBotConfig(): void {
  if (!config.token || !config.supabaseUrl || !config.supabaseKey) {
    throw new Error('Set TELEGRAM_BOT_TOKEN, SUPABASE_URL and SUPABASE_KEY');
  }
  let role: unknown;
  try {
    role = JSON.parse(Buffer.from(config.supabaseKey.split('.')[1], 'base64url').toString()).role;
  } catch {
    // Supabase secret keys are opaque; legacy service_role keys are JWTs.
  }
  if (!config.supabaseKey.startsWith('sb_secret_') && role !== 'service_role') {
    throw new Error('SUPABASE_KEY must be a server-side Supabase key');
  }
  if (!isTelegramId(Number(config.annaTelegramId)) || !/^\d+$/.test(config.annaTelegramId)) {
    throw new Error('Set ADMIN_CHAT_ID to the numeric Telegram ID of the administrator');
  }
  if (config.mode !== 'webhook' && config.mode !== 'polling') {
    throw new Error('BOT_MODE must be webhook or polling');
  }
  if (config.mode === 'webhook' && !/^[A-Za-z0-9_-]{32,256}$/.test(config.webhookSecret)) {
    throw new Error('Set TELEGRAM_WEBHOOK_SECRET to 32–256 Telegram-compatible characters');
  }
}
