const assert = require('node:assert/strict');
const { test } = require('node:test');
const { writeFileSync } = require('node:fs');

process.env.ADMIN_CHAT_ID = '123';
process.env.BOT_MODE = 'webhook';
process.env.ANNA_PHONE_NUMBER = '+79990000000';
process.env.TELEGRAM_BOT_TOKEN = 'unused-test-token';
process.env.SUPABASE_URL = 'https://supabase.invalid';
process.env.SUPABASE_KEY = 'sb_secret_test';

const { DanceBot } = require('../dist/bot');

function createStudio() {
  const student = { id: 11, telegram_id: 456, first_name: 'Маша' };
  const other = { id: 12, telegram_id: 789, first_name: 'Лена' };
  const program = {
    id: 31, type: 'group', status: 'active', title: 'High Heels · начинающие', description: 'Мягкий старт и базовые шаги.',
    start_date: '2099-12-11', updated_at: '2099-11-10', price: 1500,
    duration_minutes: 60, max_participants: 4, current_participants: 0,
    schedule: '📆 <b>Расписание:</b>\n\nПт <b>19:00</b>', group_link: 'https://t.me/+sample',
  };
  const lesson = { id: 1, program_id: program.id, session_date: '2099-12-11', session_time: '19:00' };
  const messages = new Map();
  const captures = {};
  let lastId = 0;
  let lastUpdate = 0;
  let booking;
  let storedBookings;
  let scheduleRows = [lesson];
  let application;
  let reports = 0;
  let approvals = 0;
  let reservations = 0;
  let transport;
  let reserveError;
  const allBookings = () => storedBookings ?? (booking ? [{ ...booking, programs: program }] : []);
  let catalog = [program];
  const guide = { id: 55, title: 'Что взять на занятие', content: 'Старый текст', is_published: true };

  function start() {
    const dancer = new DanceBot();
    transport = dancer.bot;
    const { booking: studentFlow, admin } = dancer.handlers;
    const lookup = id => [student, other].find(user => user.telegram_id === id);
    Object.assign(transport, {
      sendMessage: async (chat, text, opts) => {
        assert.ok(text.length <= 4096, 'Telegram text limit');
        const message = { message_id: ++lastId, chat: { id: chat, type: 'private' }, text, reply_markup: opts?.reply_markup };
        messages.set(message.message_id, message);
        return message;
      },
      answerCallbackQuery: async () => true,
      editMessageText: async (text, opts) => {
        const message = messages.get(opts.message_id);
        assert.equal(message?.chat.id, opts.chat_id);
        Object.assign(message, { text, reply_markup: opts.reply_markup });
        return message;
      },
      editMessageReplyMarkup: async (markup, opts) => {
        Object.assign(messages.get(opts.message_id), { reply_markup: markup });
        return true;
      },
    });
    Object.assign(studentFlow.userService, {
      getOrCreate: async user => lookup(user.id),
      getByTelegramId: async id => lookup(id),
      updatePhone: async (id, phone) => {
        Object.assign(lookup(id), { phone, phone_verified_at: new Date().toISOString() });
        return true;
      },
    });
    Object.assign(studentFlow.programService, {
      getAllActive: async () => catalog,
      getById: async id => catalog.find(p => p.id === id),
      getAvailablePlaces: async () => 3,
      getSessions: async id => scheduleRows.filter(row => row.program_id === id),
      getUpcomingSessionsByProgram: async () => [lesson],
      getSessionAvailability: async () => [...Array(12)].map((_, i) => ({
        id: i + 1, session_date: `2099-12-${String(i + 11).padStart(2, '0')}`,
        session_time: '19:00', free_places: i === 0 ? 0 : 1,
      })),
    });
    const getApplication = () => application && { ...application, programs: program,
      users: { telegram_id: student.telegram_id, username: 'student_test' } };
    Object.assign(studentFlow.applicationService, {
      getOpenForProgram: async () => null,
      reserve: async data => {
        if (reserveError) throw reserveError;
        reservations++;
        application = { ...data, id: 331, payment_hold_until: new Date(Date.now() + 240 * 60_000).toISOString() };
        return application;
      },
      getForUser: async (id, userId) => application && application.id === id && application.user_id === userId ? getApplication() : null,
      getById: async id => id === application?.id ? getApplication() : null,
      getUserApplications: async userId => application?.user_id === userId && application.status !== 'paid' ? [getApplication()] : [],
      getPending: async () => {
        const pending = application?.payment_reported_at && application.status === 'pending' ? [getApplication()] : [];
        return { applications: pending, count: pending.length };
      },
      reportPayment: async (id, userId) => {
        assert.equal(id, application.id);
        assert.equal(userId, application.user_id);
        if (application.payment_reported_at) return { application, changed: false };
        reports++;
        application.payment_reported_at = new Date().toISOString();
        return { application, changed: true };
      },
    });
    Object.assign(studentFlow.bookingService, {
      hasActiveBooking: async () => Boolean(booking),
      getByUserId: async (_userId, page, size) => allBookings().slice(page * size, (page + 1) * size + 1),
      confirmPayment: async id => {
        assert.equal(id, application.id);
        assert.ok(application.payment_reported_at);
        if (booking) return null;
        approvals++;
        booking = { id: 55, application_id: id, program_id: program.id, amount: program.price };
        application.status = 'paid';
        return booking;
      },
    });
    Object.assign(dancer.adminGuideHandler.guideService, {
      getAll: async () => guide.is_published ? [guide] : [],
      getAllForAdmin: async () => [guide],
      getById: async id => id === guide.id ? guide : null,
      update: async (_id, fields) => Object.assign(guide, fields),
    });
    return dancer;
  }

  let bot = start();
  const history = id => [...messages.values()].filter(message => message.chat.id === id);
  const last = id => history(id).at(-1);
  const buttons = message => message.reply_markup?.inline_keyboard?.flat() ?? [];
  const click = (id, data, message = last(id)) => {
    assert.ok(buttons(message).some(button => button.callback_data === data), `Visible button ${data} in ${message.text}`);
    return dispatch(id, data, message);
  };
  const dispatch = (id, data, message) => bot.handleUpdate({
    update_id: ++lastUpdate,
    callback_query: { id: String(lastUpdate), data, from: { id, is_bot: false }, message },
  });
  const send = (id, body) => bot.handleUpdate({
    update_id: ++lastUpdate, message: { chat: { id, type: 'private' }, from: { id, is_bot: false, first_name: 'Маша' }, ...body },
  });
  return {
    student, program, messages, buttons, click, dispatch, history, last, send, guide,
    capture: (name, message) => { captures[name] = structuredClone(message); },
    captures,
    restart: () => { bot = start(); },
    received: () => ({ application, reports, approvals, reservations }),
    failReservation: error => { reserveError = error; },
    setCatalog: items => { catalog = items; },
    setBookings: items => { storedBookings = items; },
    setSchedule: items => { scheduleRows = items; },
  };
}

async function chooseGroup(studio) {
  const { send, click, last, capture } = studio;
  await send(456, { text: '/start' });
  assert.deepEqual(last(456).reply_markup.inline_keyboard.map(row => row.map(button => button.text)), [
    ['💃 Записаться'], ['📅 Мои занятия', '🗓 Расписание студии'], ['ℹ️ Информация'],
  ]);
  assert.match(last(456).text, /👋 <b>Привет, Маша!<\/b>/);
  capture('Меню ученицы', last(456));
  await click(456, 'nav_programs');
  assert.match(last(456).text, /💃 <b>Запись открыта!<\/b>/);
  assert.match(last(456).text, /1.?500 ₽/);
  capture('Каталог занятий', last(456));
  await click(456, 'program_31');
  capture('Карточка занятия', last(456));
  await click(456, 'book_31');
}

test('actual button routes lead from catalog and phone to persisted payment and admin approval', async () => {
  const studio = createStudio();
  const { send, click, last, history, received, capture, restart } = studio;
  const buttonsFor = message => message.reply_markup.inline_keyboard[0].map(button => button.text);
  await chooseGroup(studio);
  assert.equal(last(456).reply_markup.keyboard[0][0].request_contact, true);
  await send(456, { contact: { user_id: 456, phone_number: '+79990001234' } });
  assert.deepEqual(history(456).at(-2).reply_markup, { remove_keyboard: true });
  capture('Пожелания к занятию', last(456));
  await click(456, 'notes_skip');
  assert.equal(received().reservations, 1);
  assert.equal(history(123).length, 0, 'Anya only sees reports');
  assert.match(last(456).text, /<b>Расписание:<\/b>\nПт 19:00/);
  assert.doesNotMatch(last(456).text, /&lt;\/?b&gt;/);
  assert.equal(last(456).reply_markup.inline_keyboard[0][0].text, '✅ Я оплатил(а)');
  capture('Бронь к оплате', last(456));

  restart();
  await send(456, { text: '/start' });
  await click(456, 'nav_my_bookings');
  await click(456, 'mine_applications_0');
  capture('Брони и заявки', last(456));
  await click(456, 'payment_open_331');
  const paymentCard = last(456);
  await click(456, 'payment_report_331', paymentCard);
  await click(456, 'payment_report_331', paymentCard);
  assert.equal(received().reports, 1);
  assert.equal(history(123).length, 1, 'Only one alert');
  capture('Уведомление Ане', last(123));

  await send(123, { text: '/admin' });
  assert.equal(last(123).reply_markup.inline_keyboard[0][0].text, '📋 Заявки');
  capture('Админка', last(123));
  const adminScreen = last(123);
  await click(123, 'admin_applications');
  assert.match(adminScreen.text, /ЗАЯВКА #331/);
  assert.deepEqual(buttonsFor(adminScreen), ['✅ Подтвердить', '❌ Отклонить']);
  capture('Карточка Ани', adminScreen);
  assert.equal(received().approvals, 0);
  await click(123, 'admin_confirm_331', adminScreen);
  assert.match(adminScreen.text, /Сверь в выписке/);
  assert.equal(received().approvals, 0, 'Opening bank review does not confirm');
  capture('Сверка перевода', adminScreen);
  await click(123, 'admin_verify_331', adminScreen);
  assert.equal(received().approvals, 1);
  assert.match(last(456).text, /Запись подтверждена/);
  await click(456, 'nav_my_bookings');
  assert.match(last(456).text, /High Heels/);
  capture('Подтверждённое занятие', last(456));
  await click(123, 'admin_applications', adminScreen);
  assert.match(adminScreen.text, /Нет заявок, ожидающих обработки/);

  if (process.env.DANCEBOT_CAPTURE_UX) {
    writeFileSync(process.env.DANCEBOT_CAPTURE_UX, JSON.stringify(studio.captures, null, 2));
  }
});

test('the last place can disappear before reservation, and the bot does not show payment details', async () => {
  const studio = createStudio();
  studio.failReservation({ message: 'no_places' });
  await chooseGroup(studio);
  await studio.send(456, { contact: { user_id: 456, phone_number: '+79990001234' } });
  await studio.click(456, 'notes_skip');
  assert.match(studio.last(456).text, /нет свободных мест/);
  assert.equal(studio.history(456).some(message => message.text.includes('Т-Банк')), false);
  assert.deepEqual(studio.buttons(studio.last(456)).map(b => b.callback_data).slice(0, 2), [
    'nav_my_bookings', 'nav_programs',
  ]);
});

test('stored verified phone, private payment card and expired instructions behave safely', async () => {
  const studio = createStudio();
  Object.assign(studio.student, { phone: '+79990001234', phone_verified_at: new Date().toISOString() });
  await chooseGroup(studio);
  assert.match(studio.buttons(studio.last(456))[0].text, /1234/);
  assert.doesNotMatch(studio.buttons(studio.last(456))[0].text, /999000/);
  await studio.click(456, 'booking_phone_saved');
  await studio.click(456, 'notes_skip');
  const card = studio.last(456);

  await studio.dispatch(789, 'payment_open_331', { ...card, chat: { id: 789, type: 'private' } });
  assert.match(studio.last(789).text, /Заявка не найдена/);
  assert.doesNotMatch(studio.last(789).text, /Т-Банк/);
  studio.received().application.payment_hold_until = new Date(Date.now() - 60_000).toISOString();
  await studio.dispatch(456, 'payment_open_331', card);
  assert.doesNotMatch(studio.last(456).text, /Т-Банк/);
  assert.match(studio.last(456).text, /Время брони вышло/);
  await studio.click(456, 'payment_report_331');
  assert.match(studio.last(456).text, /после окончания брони/);
});

test('open group dates paginate and remember the selection without offering full sessions', async () => {
  const studio = createStudio();
  studio.program.type = 'open_group';
  studio.program.single_price = 500;
  await studio.send(456, { text: '/programs' });
  await studio.click(456, 'program_31');
  await studio.click(456, 'book_31');
  await studio.click(456, 'option_full_31');
  const dates = studio.last(456);
  assert.equal(studio.buttons(dates).some(button => button.callback_data === 'toggle_full_1'), false);
  for (const id of [2, 3, 4]) await studio.click(456, `toggle_full_${id}`, dates);
  await studio.click(456, 'booking_dates_1', dates);
  await studio.click(456, 'toggle_full_10', dates);
  assert.match(dates.text, /Выбрано: <b>4\/4<\/b>/);
  await studio.click(456, 'full_done', dates);
  assert.ok(studio.last(456).reply_markup.keyboard[0][0].request_contact);
});

test('admin guide content can be previewed and saved from the previously dead edit button', async () => {
  const studio = createStudio();
  await studio.send(123, { text: '/admin' });
  await studio.click(123, 'admin_guides');
  await studio.click(123, 'admin_guide_edit_55');
  await studio.send(123, { text: 'Возьми воду & удобные туфли.' });
  assert.equal(studio.guide.content, 'Старый текст');
  assert.match(studio.last(123).text, /&amp;/);
  const oldPreview = studio.last(123);
  await studio.send(123, { text: 'Возьми воду & удобные туфли. Увидимся!' });
  const preview = studio.last(123);
  await studio.click(123, 'admin_guide_save', oldPreview);
  assert.equal(studio.guide.content, 'Старый текст');
  await studio.click(123, 'admin_guide_save', preview);
  assert.match(studio.guide.content, /Возьми воду &amp;.*Увидимся!/);
  await studio.click(123, 'admin_guide_delete_55');
  assert.equal(studio.guide.is_published, true);
  await studio.click(123, 'admin_guide_unpublish_55');
  assert.equal(studio.guide.is_published, false);
  await studio.click(123, 'admin_guide_publish_55');
  assert.equal(studio.guide.is_published, true);
});


test('Мои занятия uses the original buttons and hides archived, past and duplicate group bookings before paging', async () => {
  const studio = createStudio();
  const active = { ...studio.program, id: 31, title: 'Актуальная группа' };
  const archived = { ...active, id: 32, status: 'inactive', title: 'Архивная группа' };
  const ended = { ...active, id: 33, end_date: '2000-01-05', title: 'Завершённый курс' };
  const past = { ...active, id: 34, title: 'Старые даты' };
  const oneTime = { ...active, id: 35, type: 'open_group', title: 'Прошедшее разовое' };
  const pastPass = { ...active, id: 36, type: 'open_group', title: 'Прошедший абонемент' };
  const currentPass = { ...active, id: 37, type: 'open_group', title: 'Действующий абонемент' };
  const set = (programs, id, extra = {}) => ({
    id, programs, program_id: programs.id, amount: 1500, ...extra,
  });
  studio.setSchedule([
    { id: 1, program_id: 31, session_date: '2099-12-11', session_time: '19:00' },
    { id: 2, program_id: 34, session_date: '2000-01-02', session_time: '19:00' },
    { id: 3, program_id: 35, session_date: '2000-01-03', session_time: '19:00' },
    { id: 4, program_id: 35, session_date: '2099-12-12', session_time: '19:00' },
    { id: 5, program_id: 36, session_date: '2000-01-04', session_time: '19:00' },
    { id: 6, program_id: 37, session_date: '2000-01-05', session_time: '18:30' },
    { id: 7, program_id: 37, session_date: '2099-12-13', session_time: '20:00' },
  ]);
  studio.setBookings([
    ...Array.from({ length: 17 }, (_, i) => set(archived, 90 - i)),
    set(ended, 73), set(past, 72), set(oneTime, 71, { session_id: 3 }),
    set(pastPass, 70, { application: { session_ids: [5] } }),
    set(active, 69), set(active, 68), set(currentPass, 67, { application: { session_ids: [6, 7] } }),
  ]);
  await studio.send(456, { text: '/start' });
  await studio.click(456, 'nav_my_bookings');
  const screen = studio.last(456);
  assert.match(screen.text, /^📅 <b>Мои занятия<\/b>/);
  assert.equal((screen.text.match(/Актуальная группа/g) || []).length, 1);
  assert.doesNotMatch(screen.text, /Архивная группа|Завершённый курс|Старые даты|Прошедшее разовое|Прошедший абонемент/);
  assert.match(screen.text, /Действующий абонемент/);
  assert.match(screen.text, /18:30/);
  assert.match(screen.text, /20:00/);
  assert.deepEqual(studio.buttons(screen).map(b => b.text), [
    '💃 Записаться ещё', '💳 Брони и заявки', '💬 Написать Ане', '🏠 В меню',
  ]);
});
