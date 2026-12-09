jest.mock('../dist/database/supabase', () => ({}));
const { AdminAddProgramHandler } = require('../dist/handlers/adminAddProgramHandler');
const { formatProgram } = require('../dist/utils/formatters');

test.each(['intensive', 'individual', 'group', 'open_group'])('%s supports three hours', async type => {
  const sendMessage = jest.fn();
  const handler = new AdminAddProgramHandler({ sendMessage }, {});
  const select = data => handler.handleCallback(1, data);
  await handler.start(1);
  await select('add_type_' + type);
  const perDay = type === 'group' || type === 'open_group';
  if (perDay) {
    await select('day_mon');
    await select('time_18');
  }
  const buttons = sendMessage.mock.lastCall[2].reply_markup.inline_keyboard.flat();
  expect(buttons.map(b => b.text)).toEqual(perDay
    ? ['1 час (60 мин)', '1,5 часа (90 мин)', '2 часа (120 мин)', '3 часа (180 мин)', '❌ Отмена']
    : ['1 час', '1,5 часа', '2 часа', '3 часа', '❌ Отмена']);
  await select(buttons[3].callback_data);
  expect(sendMessage.mock.calls.map(call => call[1]).join('\n')).toContain(
    perDay ? 'Пн 18:00–21:00 (180 мин)' : 'Длительность установлена: 3 часа'
  );
});

test('student card shows three hours', () => {
  expect(formatProgram({ type: 'intensive', title: 'Танцы', duration_minutes: '180', price: 1000 }))
    .toContain('3 часа');
});

test('group preview uses the selected duration', async () => {
  const sendMessage = jest.fn();
  const handler = new AdminAddProgramHandler({ sendMessage }, {});
  await handler.start(1);
  for (const choice of ['add_type_group', 'day_mon', 'time_18', 'duration_180', 'schedule_done']) {
    await handler.handleCallback(1, choice);
  }
  await handler.showPreview(1);
  expect(sendMessage.mock.lastCall[1]).toContain('Длительность: <b>3 часа</b>');
});

test('Класс creates a single three-hour session on the selected date', async () => {
  const sendMessage = jest.fn();
  const service = { createProgram: jest.fn().mockResolvedValue({ id: 42 }), createSessions: jest.fn() };
  const handler = new AdminAddProgramHandler({ sendMessage }, service);
  const select = data => handler.handleCallback(1, data);
  await handler.start(1);
  const button = sendMessage.mock.lastCall[2].reply_markup.inline_keyboard.flat()
    .find(b => b.text.includes('Класс'));
  expect(button).toBeDefined();
  await select(button.callback_data);
  await select('duration_180');
  expect(sendMessage.mock.lastCall[1]).toContain('название класса');
  await handler.handleText(1, 'High Heels');
  await handler.handleText(1, 'Хореография');
  await select('add_date_manual');
  await handler.handleText(1, '15.12.26');
  await select('int_time_18');
  await handler.handleText(1, '1500');
  await handler.handleText(1, '12');
  await select('add_confirm');
  expect(service.createProgram).toHaveBeenCalledWith(expect.objectContaining({
    type: 'intensive', start_date: '2026-12-15', end_date: '2026-12-15', duration_minutes: 180,
  }));
  expect(service.createSessions).toHaveBeenCalledWith(42, [
    { date: '2026-12-15', time: '18:00', duration_minutes: 180 },
  ]);
});
