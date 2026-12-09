import express, { ErrorRequestHandler } from 'express';
import { createBot } from './bot';
import { config, validateBotConfig } from './config';
import { createWebhookHandler } from './webhook';
import { setupWebhook } from './setupWebhook';

validateBotConfig();
const app = express();
const bot = createBot();

app.get('/api/bot', (_req, res) => {
  res.json({ status: 'Bot alive' });
});

if (config.mode === 'webhook') {
  const { authenticate, receive } = createWebhookHandler(config.webhookSecret, update => bot.handleUpdate(update));
  app.post('/api/bot', authenticate, express.json({ limit: '128kb' }), receive);
}

const rejectInvalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 500;
  if (status === 500) console.error('HTTP request failed');
  res.sendStatus(status);
};
app.use(rejectInvalidBody);

const port = Number(process.env.PORT || 8080);
app.listen(port, '0.0.0.0', () => {
  console.log(`Server started on port ${port} (${config.mode})`);
  const webhookUrl = process.env.TELEGRAM_WEBHOOK_URL;
  if (config.mode === 'webhook' && webhookUrl) {
    void setupWebhook(webhookUrl).catch((error: Error) => {
      console.error('Webhook registration failed:', error.message);
    });
  }
});
