import { TelegramClient } from './bot/telegramClient';
import { config, validateBotConfig } from './config';

export async function setupWebhook(webhookUrl: string): Promise<void> {
  if (!URL.canParse(webhookUrl)) {
    throw new Error('TELEGRAM_WEBHOOK_URL must be an HTTPS URL ending in /api/bot');
  }
  const url = new URL(webhookUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/api/bot') {
    throw new Error('TELEGRAM_WEBHOOK_URL must be an HTTPS URL ending in /api/bot');
  }
  await new TelegramClient(config.token).setWebhook(url.href, config.webhookSecret);
  console.log('Telegram webhook registered');
}

if (require.main === module) {
  void Promise.resolve().then(() => {
    validateBotConfig();
    if (config.mode !== 'webhook') throw new Error('Set BOT_MODE=webhook');
    return setupWebhook(process.env.TELEGRAM_WEBHOOK_URL ?? '');
  }).catch((error: Error) => {
    console.error('Webhook registration failed:', error.message);
    process.exitCode = 1;
  });
}
