const assert = require('node:assert/strict');
const { test } = require('node:test');
process.env.SUPABASE_URL = 'https://supabase.invalid';
process.env.SUPABASE_KEY = 'sb_secret_test';

const { AdminAddProgramHandler } = require('../dist/handlers/adminAddProgramHandler');
const { formatProgram } = require('../dist/utils/formatters');

function recordMessages() {
  const messages = [];
  return { messages, sendMessage: async (...args) => { messages.push(args); } };
}

for (const type of ['intensive', 'individual', 'group', 'open_group']) {
  test(`${type} supports three hours`, async () => {
    const bot = recordMessages();
    const handler = new AdminAddProgramHandler(bot, {});
    const select = data => handler.handleCallback(1, data);
    await handler.start(1);
    await select('add_type_' + type);
    const perDay = type === 'group' || type === 'open_group';
    if (perDay) {
      await select('day_mon');
      await select('time_18');
    }
    const buttons = bot.messages.at(-1)[2].reply_markup.inline_keyboard.flat();
    assert.deepEqual(buttons.map(b => b.text), perDay
      ? ['1 час (60 мин)', '1,5 часа (90 мин)', '2 часа (120 мин)', '3 часа (180 мин)', '❌ Отмена']
      : ['1 час', '1,5 часа', '2 часа', '3 часа', '❌ Отмена']);
    await select(buttons[3].callback_data);
    assert.ok(bot.messages.map(call => call[1]).join('\n').includes(
      perDay ? 'Пн 18:00–21:00 (180 мин)' : 'Длительность установлена: 3 часа'
    ));
  });
}

test('student card shows three hours and escapes program text', () => {
  const card = formatProgram({ type: 'intensive', title: 'Танцы & класс', description: '<класс>',
    duration_minutes: '180', price: 1000 });
  assert.ok(card.includes('3 часа'));
  assert.ok(card.includes('Танцы &amp; класс'));
  assert.ok(card.includes('&lt;класс&gt;'));
});

test('group preview uses the selected duration', async () => {
  const bot = recordMessages();
  const handler = new AdminAddProgramHandler(bot, {});
  await handler.start(1);
  for (const choice of ['add_type_group', 'day_mon', 'time_18', 'duration_180', 'schedule_done']) {
    await handler.handleCallback(1, choice);
  }
  await handler.showPreview(1);
  assert.ok(bot.messages.at(-1)[1].includes('Длительность: <b>3 часа</b>'));
});

test('Класс creates a single three-hour session on the selected date', async () => {
  const bot = recordMessages();
  let program;
  let sessions;
  const service = {
    createProgram: async (data, dates) => { program = data; sessions = dates; return 42; },
  };
  const handler = new AdminAddProgramHandler(bot, service);
  const select = data => handler.handleCallback(1, data);
  await handler.start(1);
  const button = bot.messages.at(-1)[2].reply_markup.inline_keyboard.flat().find(b => b.text.includes('Класс'));
  assert.ok(button);
  await select(button.callback_data);
  await select('duration_180');
  assert.ok(bot.messages.at(-1)[1].includes('название класса'));
  await handler.handleText(1, 'High Heels');
  await handler.handleText(1, 'Хореография');
  await select('add_date_manual');
  await handler.handleText(1, '15.12.99');
  await select('int_time_18');
  await handler.handleText(1, '1500');
  await handler.handleText(1, '12');
  await select('add_confirm');
  assert.equal(program.type, 'intensive');
  assert.equal(program.start_date, '2099-12-15');
  assert.equal(program.end_date, '2099-12-15');
  assert.equal(program.duration_minutes, 180);
  assert.deepEqual(sessions, [{ date: '2099-12-15', time: '18:00' }]);
});
