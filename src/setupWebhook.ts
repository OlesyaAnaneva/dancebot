import { TelegramClient } from './bot/telegramClient';
import { config, validateBotConfig } from './config';

async function setup(): Promise<void> {
  validateBotConfig();
  if (config.mode !== 'webhook') throw new Error('Set BOT_MODE=webhook');
  const url = new URL(process.env.TELEGRAM_WEBHOOK_URL || '');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/api/bot') {
    throw new Error('TELEGRAM_WEBHOOK_URL must be an HTTPS URL ending in /api/bot');
  }
  await new TelegramClient(config.token).setWebhook(url.href, config.webhookSecret);
  console.log('Telegram webhook registered');
}

void setup().catch(() => {
  console.error('Webhook registration failed. Check BOT_MODE, webhook URL, secret and bot token.');
  process.exitCode = 1;
});
