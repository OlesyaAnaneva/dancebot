import type TelegramBot from 'node-telegram-bot-api';

export function generateMainKeyboard(): TelegramBot.InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [{ text: '💃 Записаться', callback_data: 'nav_programs' }],
      [{ text: '📅 Мои занятия', callback_data: 'nav_my_bookings' },
      { text: '🗓 Расписание студии', callback_data: 'nav_schedule' }],
      [{ text: 'ℹ️ Информация', callback_data: 'nav_info' }],
    ]
  };
}

export function generateAdminKeyboard(): TelegramBot.InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "📋 Заявки", callback_data: "admin_applications" },
        { text: "👥 Записи", callback_data: "admin_bookings" }
      ],

      [
        { text: "💃 Активности", callback_data: "admin_activities" },
        { text: "📅 Расписание", callback_data: "admin_my_schedule" }
      ],

      [
        { text: "📊 Статистика", callback_data: "admin_stats" },
        { text: "📢 Рассылка", callback_data: "admin_broadcast" }
      ],

      [
        { text: "📚 Гайды", callback_data: "admin_guides" },
        { text: "🎉", callback_data: "admin_celebrate" }
      ]
    ]
  };
}

export function pageButtons(
  page: number, hasNext: boolean, prefix: string,
): TelegramBot.InlineKeyboardButton[] {
  return [
    ...(page > 0 ? [{ text: '⬅️ Назад', callback_data: `${prefix}${page - 1}` }] : []),
    ...(hasNext ? [{ text: '➡️ Дальше', callback_data: `${prefix}${page + 1}` }] : []),
  ];
}

export function buttonLabel(text: string, length = 38): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > length ? chars.slice(0, length - 1).join('') + '…' : chars.join('');
}
