const assert = require('node:assert/strict');
const { test } = require('node:test');
process.env.ADMIN_CHAT_ID = '123';
process.env.BOT_MODE = 'webhook';
process.env.TELEGRAM_BOT_TOKEN = 'unused-test-token';
process.env.SUPABASE_URL = 'https://supabase.invalid';
process.env.SUPABASE_KEY = 'sb_secret_test';

const { AdminService } = require('../dist/database/services/AdminService');
const { CallbackHandler } = require('../dist/handlers/callbackHandler');
const { BookingHandler } = require('../dist/handlers/bookingHandler');
const { DanceBot } = require('../dist/bot');

test('configured administrator alone can use admin routes in a private chat', async () => {
  const actions = [];
  const calls = [];
  const client = { answerCallbackQuery: async (...args) => calls.push(args) };
  const handler = new CallbackHandler(client, { showAdminPanel: async () => actions.push('admin') },
    {}, {}, {}, {}, { handleCallback: async (_chat, data) => actions.push(data) }, { resetDraft() {} }, new AdminService());
  const query = (from, data, type = 'private', chatId = from) => ({
    id: 'query', from: { id: from, is_bot: false }, data, message: { chat: { id: chatId, type } },
  });
  for (const action of ['admin_panel', 'admin_confirm_10', 'admin_verify_10', 'admin_decline_10', 'admin_remove_10', 'group_link_skip', 'add_confirm', 'guide_category_general', 'broadcast_confirm']) {
    await handler.handle(query(456, action));
    assert.equal(calls.at(-1)[1].text, '⛔ Нет доступа');
  }
  await handler.handle(query(123, 'admin_panel', 'group', -123));
  await handler.handle(query(123, 'admin_panel', 'private', 456));
  assert.deepEqual(actions, []);
  await handler.handle(query(123, 'admin_panel'));
  await handler.handle(query(123, 'add_confirm'));
  assert.deepEqual(actions, ['admin', 'add_confirm']);
});

test('student text stays out of the active administrator wizard', async () => {
  const bot = new DanceBot();
  const admin = [];
  const students = [];
  bot.adminGuideHandler.handleGuideInput = async (_id, text) => { admin.push(text); return true; };
  bot.handlers.booking.handleMessage = async (_id, text) => { students.push(text); };
  const send = (id, text) => bot.handleUpdate({ update_id: id, message: {
    chat: { id, type: 'private' }, from: { id, is_bot: false }, text,
  } });
  await send(456, 'заметка ученицы');
  await send(123, 'название гайда');
  assert.deepEqual(admin, ['название гайда']);
  assert.deepEqual(students, ['заметка ученицы']);
});

test('booking clears the contact keyboard and displays payment only after a successful reservation', async () => {
  const messages = [];
  let writes = 0;
  const client = { sendMessage: async (_chat, text, options) => {
    messages.push({ text, options });
    return { message_id: messages.length };
  }, editMessageReplyMarkup: async () => true };
  const program = { id: 1, type: 'group', status: 'active', title: 'Танцы & класс', price: 800,
    current_participants: 0, max_participants: 5 };
  const applicationService = {
    getOpenForProgram: async () => null,
    reserve: async data => {
      assert.equal(data.amount, 800);
      assert.ok(!messages.some(({ text }) => text.includes('Т-Банк')));
      writes++;
      return { ...data, id: 7, payment_hold_until: new Date(Date.now() + 20 * 60_000).toISOString() };
    },
  };
  let contactWrites = 0;
  const user = { id: 77, phone: '+79990000000', first_name: 'Аня' };
  const notificationService = { sendNewApplication: async () => { throw new Error('Telegram unavailable'); } };
  const handler = new BookingHandler(client, applicationService, { getById: async () => program },
    { getOrCreate: async () => user, getByTelegramId: async () => user, updatePhone: async () => ++contactWrites > 1 },
    notificationService, { hasActiveBooking: async () => false });
  const student = { id: 456, first_name: 'Ученик' };
  const contact = { user_id: student.id, phone_number: user.phone };
  await handler.startBooking(456, 1, student);
  assert.equal(messages.at(-1).options.reply_markup.keyboard[0][0].request_contact, true);
  await handler.handleContact(456, { user_id: 789, phone_number: user.phone }, student);
  assert.equal(contactWrites, 0);
  assert.equal(messages.at(-1).options?.reply_markup.keyboard?.[0][0].request_contact, true);
  await handler.handleContact(456, contact, student);
  assert.equal(contactWrites, 1);
  assert.equal(messages.at(-1).options?.reply_markup.keyboard?.[0][0].request_contact, true);

  const beforeContact = messages.length;
  await handler.handleContact(456, contact, student);
  assert.equal(contactWrites, 2);
  assert.deepEqual(messages[beforeContact].options.reply_markup, { remove_keyboard: true });
  const notesPrompt = messages[beforeContact + 1];
  assert.equal(notesPrompt.options.reply_markup.inline_keyboard[0][0].callback_data, 'notes_skip');
  const notesMessageId = messages.length;
  await handler.handleContact(456, contact, student);
  assert.equal(contactWrites, 2);
  assert.equal(messages.length, notesMessageId);
  await handler.handleNotes(456, 'нет', notesMessageId - 1);
  assert.equal(writes, 0);
  await handler.handleNotes(456, 'нет', notesMessageId);
  assert.equal(writes, 1);
  assert.ok(messages.at(-1).text.includes('Место удерживается до'));
  assert.equal(messages.at(-1).options.reply_markup.inline_keyboard[0][0].callback_data, 'payment_report_7');
  await handler.handleNotes(456, 'нет', notesMessageId);
  assert.equal(writes, 1);
  assert.equal(messages.filter(({ options }) => options?.reply_markup?.remove_keyboard).length, 1);
});
