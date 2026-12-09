const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');

process.env.ADMIN_CHAT_ID = '123';
process.env.BOT_MODE = 'webhook';
process.env.TELEGRAM_BOT_TOKEN = 'sandbox-only';
process.env.SUPABASE_URL = 'https://supabase.invalid';
process.env.SUPABASE_KEY = 'sb_secret_test';

class TelegramDouble extends EventEmitter {
  messages = [];
  onText() {}
  answerCallbackQuery = async () => true;
  sendMessage = async (chatId, text, options) => {
    this.messages.push({ chatId, text, options, message_id: this.messages.length + 1 });
    return this.messages.at(-1);
  };
}

let pollingLibrary;
try {
  pollingLibrary = require.resolve('node-telegram-bot-api');
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}
if (pollingLibrary) {
  require.cache[pollingLibrary] = { id: pollingLibrary, filename: pollingLibrary, loaded: true, exports: TelegramDouble };
}
const { BroadcastHandler } = require('../dist/handlers/broadcastHandler');
const { AdminService } = require('../dist/database/services/AdminService');
const { DanceBot } = require('../dist/bot');
const { supabase } = require('../dist/database/supabase');

function setup({
  audience = async () => [456, 789],
  fault = () => undefined,
  wait = async () => undefined,
} = {}) {
  const messages = [];
  const client = {
    sendMessage: async (chatId, text, options) => {
      messages.push({ chatId, text, options });
      const error = fault(chatId, text);
      if (error) throw error;
      return { message_id: messages.length };
    },
  };
  const programs = { getAllActive: async () => [], getById: async () => null };
  const handler = new BroadcastHandler(client, { getUsersBySegment: audience }, programs, wait);
  const click = (data, id = 0, user = 123, chat = user) => handler.handleCallback(chat, user, data, id);
  const type = (text, user = 123, chat = user) => handler.handleText(chat, user, text);
  return { messages, click, type };
}

async function untilResult(messages) {
  for (let attempt = 0; attempt < 70; attempt++) {
    const result = messages.find(message => message.chatId === 123 && message.text.includes('Принято Telegram:'));
    if (result) return result.text;
    await delay(10);
  }
  assert.fail('No broadcast result');
}

test('all recipients remain available with an empty catalog, and access is private', async () => {
  const { messages, click, type } = setup();
  await click('admin_broadcast', 0, 999);
  await click('admin_broadcast', 0, 123, -123);
  assert.equal(await type('Не текст администратора', 999), false);
  assert.equal(messages.length, 0);

  await click('admin_broadcast');
  const rows = messages.at(-1).options.reply_markup.inline_keyboard;
  assert.deepEqual(rows.flat().map(button => button.callback_data), ['broadcast_active', 'broadcast_all', 'broadcast_cancel']);
});

test('test-send and real broadcast preserve underscores, HTML characters and the preview audience', async () => {
  let reads = 0;
  const { messages, click, type } = setup({ audience: async () => {
    reads++;
    return [456, 789];
  } });
  const draftText = 'Урок_3: поворот <45° & больше, [посмотреть] и *три часа';
  await click('broadcast_all');
  await type(draftText);
  const preview = messages.length;
  assert.match(messages.at(-1).text, /\(2 чел\.\)/);
  assert.equal(messages.at(-1).options.parse_mode, 'HTML');

  await click('broadcast_self', preview);
  const self = messages.at(-1);
  assert.equal(self.chatId, 123);
  assert.equal(self.options.parse_mode, 'HTML');
  assert.match(self.text, /^💌 <b>Сообщение от Ани!<\/b>/);
  assert.ok(self.text.includes(draftText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')));
  assert.equal(messages.filter(message => message.chatId !== 123).length, 0);

  await click('broadcast_confirm', preview - 1);
  assert.match(messages.at(-1).text, /устарел/);
  assert.equal(messages.filter(message => message.chatId !== 123).length, 0);
  await Promise.all([click('broadcast_confirm', preview), click('broadcast_confirm', preview)]);
  assert.match(await untilResult(messages), /Принято Telegram: 2 из 2/);
  assert.deepEqual(messages.filter(message => message.chatId !== 123).map(message => [message.chatId, message.text, message.options]),
    [[456, self.text, self.options], [789, self.text, self.options]]);
  assert.equal(reads, 1);
});

test('audience errors and missing text are explicit, and the draft accepts a retry', async () => {
  let attempts = 0;
  const { messages, click, type } = setup({ audience: async () => {
    if (++attempts === 1) throw new Error('DB unavailable');
    return [456];
  } });
  await click('broadcast_active');
  assert.equal(await type(undefined), true);
  assert.match(messages.at(-1).text, /пришли текст/);
  await type('Есть изменения');
  assert.match(messages.at(-1).text, /Не удалось подготовить/);
  await type('Есть изменения');
  assert.match(messages.at(-1).text, /\(1 чел\.\)/);
});

test('explicit Telegram flood wait is retried, blocked chats are counted, and nobody is duplicated', async () => {
  const seen = [];
  const waits = [];
  const { messages, click, type } = setup({
    audience: async () => [456, 789, 987],
    wait: async ms => { waits.push(ms); },
    fault: chatId => {
      if (chatId === 123) return;
      const first = !seen.includes(chatId);
      seen.push(chatId);
      if (chatId === 456 && first) return { response: { statusCode: 429, body: { parameters: { retry_after: 2 } } } };
      if (chatId === 789) return { status: 403 };
    },
  });
  await click('broadcast_all');
  await type('Тест');
  await click('broadcast_confirm', messages.length);
  const result = await untilResult(messages);
  assert.match(result, /Принято Telegram: 2 из 3/);
  assert.match(result, /Чат недоступен для бота: 1/);
  assert.deepEqual(seen, [456, 456, 789, 987]);
  assert.deepEqual(waits, [2000, 50, 50]);
});

test('a failed send is reported, a long flood wait stops further messages', async () => {
  const { messages, click, type } = setup({
    audience: async () => [456, 789, 987],
    fault: id => id === 456 ? { status: 400 } : id === 789 ? { status: 429, retryAfter: 180 } : undefined,
  });
  await click('broadcast_all');
  await type('Тест');
  await click('broadcast_confirm', messages.length);
  const result = await untilResult(messages);
  assert.match(result, /Telegram не принял ни одного/);
  assert.match(result, /Другие ошибки отправки: 1/);
  assert.match(result, /Осталось без отправки: 2/);
  assert.equal(messages.some(message => message.chatId === 987), false);
});

test('audiences page through Supabase, de-duplicate IDs, and surface database errors', async t => {
  let unavailable = false;
  const users = [
    { id: 1, telegram_id: 456 }, { id: 2, telegram_id: '456' }, { id: 3, telegram_id: 789 },
    { id: 4, telegram_id: -100 }, { id: 5, telegram_id: null }, { id: 6, telegram_id: 888 },
  ];
  const bookings = [
    { id: 1, user_id: 1, program_id: 31, status: 'confirmed' },
    { id: 2, user_id: 2, program_id: 31, status: 'confirmed' },
    { id: 3, user_id: 3, program_id: 31, status: 'confirmed' },
    { id: 4, user_id: 6, program_id: 32, status: 'confirmed' },
    { id: 5, user_id: 6, program_id: 31, status: 'pending' },
  ];
  t.mock.method(supabase, 'from', table => {
    let rows = table === 'users' ? users : bookings;
    const query = {
      select: () => query,
      order: () => query,
      limit: () => query,
      gt: (key, value) => { rows = rows.filter(row => row[key] > value); return query; },
      eq: (key, value) => { rows = rows.filter(row => row[key] === value); return query; },
      in: (key, values) => { rows = rows.filter(row => values.includes(row[key])); return query; },
      then: resolve => resolve(unavailable ? { data: null, error: new Error('DB unavailable') }
        : { data: rows.slice(0, 2), error: null }),
    };
    return query;
  });
  const service = new AdminService();
  assert.deepEqual(await service.getUsersBySegment('all'), [456, 789, 888]);
  assert.deepEqual(await service.getUsersBySegment('active'), [456, 789, 888]);
  assert.deepEqual(await service.getUsersBySegment('program_31'), [456, 789]);
  assert.deepEqual(await service.getUsersBySegment('program_404'), []);
  unavailable = true;
  await assert.rejects(service.getUsersBySegment('all'), /DB unavailable/);
});

test('broadcast text goes through real routing even with an unfinished three-hour class wizard', async () => {
  const bot = new DanceBot();
  const telegram = new TelegramDouble();
  const client = bot.getBot ? bot.getBot() : bot.bot;
  client.sendMessage = telegram.sendMessage;
  client.answerCallbackQuery = telegram.answerCallbackQuery;
  bot.handlers.admin.broadcast.adminService.getUsersBySegment = async () => [456];
  bot.handlers.admin.broadcast.programService.getAllActive = async () => [];
  let updateId = 0;
  const chat = { id: 123, type: 'private' };
  const from = { id: 123, is_bot: false };
  const send = async update => {
    if (bot.handleUpdate) await bot.handleUpdate({ ...update, update_id: ++updateId });
    else if (update.message) await client.listeners('message')[0](update.message);
    else await client.listeners('callback_query')[0](update.callback_query);
  };
  const click = (data, messageId = telegram.messages.length) => send({ callback_query: {
    id: String(++updateId), data, from, message: { chat, message_id: messageId },
  } });
  await click('admin_add_program');
  await click('add_type_class');
  await click('duration_180');
  assert.match(telegram.messages.at(-1).text, /название класса/);
  await click('admin_broadcast');
  await click('broadcast_all');
  await send({ message: { chat, from, text: 'Обновление_расписания: занятие в 19:00' } });
  assert.match(telegram.messages.at(-1).text, /\(1 чел\.\)/);
  await click('broadcast_confirm');
  assert.match(await untilResult(telegram.messages), /Принято Telegram: 1 из 1/);
  assert.match(telegram.messages.find(message => message.chatId === 456).text, /Обновление_расписания/);
});
