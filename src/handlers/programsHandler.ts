import type TelegramBot from 'node-telegram-bot-api';
import type { TelegramClient } from '../bot/telegramClient';
import { ProgramService } from '../database/services/ProgramService';
import { Program } from '../database/models/Program';
import { escapeHtml, formatProgram } from '../utils/formatters';
import { buttonLabel, pageButtons } from '../utils/keyboards';
import { isProgramOpen } from '../utils/bookingRules';

const formats = {
  group: { title: '👥 ГРУППОВЫЕ ЗАНЯТИЯ', icon: '👥' },
  intensive: { title: '🔥 ИНТЕНСИВЫ', icon: '🔥' },
  open_group: { title: '🚪 ОТКРЫТЫЕ ГРУППЫ', icon: '🚪' },
  individual: { title: '👤 ИНДИВИДУАЛЬНЫЕ ЗАНЯТИЯ', icon: '👤' },
};

export class ProgramsHandler {
  constructor(private bot: TelegramClient, private programService: ProgramService) {}

  async showPrograms(chatId: number, type = 'all', page = 0, messageId?: number): Promise<void> {
    const programs = (await this.programService.getAllActive()).filter(program =>
      isProgramOpen(program) && (type === 'all' || program.type === type),
    );
    const types = Object.keys(formats) as Program['type'][];
    const ordered = types.flatMap(kind => programs.filter(program => program.type === kind));
    const pageSize = 8;
    const currentPage = Math.min(page, Math.max(0, Math.ceil(ordered.length / pageSize) - 1));
    const displayed = ordered.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
    const rows: TelegramBot.InlineKeyboardButton[][] = [];
    const sections: string[] = [];

    for (const kind of types) {
      const visible = displayed.filter(program => program.type === kind);
      if (!visible.length) continue;
      const format = formats[kind];
      const lines = visible.map((program, index) => {
        rows.push([{ text: `${format.icon} ${buttonLabel(program.title, 25)}`, callback_data: `program_${program.id}` }]);
        let price = `   💰 ${program.price} ₽`;
        if (program.type === 'open_group') {
          price = `   💰 <b>4 занятия:</b> ${program.price} ₽`;
          if (program.single_price != null) price += `\n   💳 <b>Разовое:</b> ${program.single_price} ₽`;
        }
        const free = Math.max(0, program.max_participants - program.current_participants);
        return `${index + 1}. <b>${escapeHtml(buttonLabel(program.title, 100))}</b>\n` +
          (program.start_date ? `   📅 ${escapeHtml(program.start_date)}\n` : '') +
          `   👥 ${free} мест\n${price}`;
      });
      sections.push(`<b>${format.title}</b>\n\n${lines.join('\n\n')}`);
    }

    const pagination = pageButtons(currentPage, (currentPage + 1) * pageSize < ordered.length, `catalog_${type}_`);
    if (pagination.length) rows.push(pagination);
    if (type !== 'all') rows.push([{ text: '📋 Все программы', callback_data: 'nav_programs' }]);
    if (sections.length) {
      rows.push([
        { text: '💬 Спросить Аню', url: 'https://t.me/anv_karelina' },
        { text: '🏠 В меню', callback_data: 'nav_start' },
      ]);
    } else {
      rows.push(
        [{ text: '💬 Написать Ане', url: 'https://t.me/anv_karelina' }],
        [{ text: '🏠 В меню', callback_data: 'nav_start' }],
      );
    }
    const text = sections.length ? `💃 <b>Запись открыта!</b>\n\n${sections.join('\n\n──────────────\n\n')}`
      : '📭 Сейчас нет активных занятий.\n\nСледи за обновлениями 💛';
    await this.showScreen(chatId, text, rows, messageId);
  }

  async showProgramDetails(chatId: number, programId: number, messageId?: number): Promise<void> {
    const program = await this.programService.getById(programId);
    if (!program || !isProgramOpen(program)) {
      await this.showScreen(chatId, 'Запись на это занятие закрыта.', [
        [{ text: '📋 Все программы', callback_data: 'nav_programs' }],
      ], messageId);
      return;
    }
    const rows: TelegramBot.InlineKeyboardButton[][] = [];
    let display = program;
    if (program.type === 'individual') {
      rows.push([{ text: '📝 Записаться', callback_data: `book_${programId}` }]);
    } else if (program.type === 'open_group') {
      rows.push([{ text: '📝 Записаться', callback_data: `book_${programId}` }]);
    } else {
      const free = await this.programService.getAvailablePlaces(programId);
      display = { ...program, current_participants: Math.max(0, program.max_participants - free) };
      if (free > 0) rows.push([{ text: '📝 Записаться', callback_data: `book_${programId}` }]);
      else rows.push([{ text: '💬 Спросить Аню', url: 'https://t.me/anv_karelina' }]);
    }
    rows.push(
      [
        { text: '📍 Адрес студии', callback_data: 'nav_studio' },
        { text: '👗 Что взять', callback_data: 'nav_equipment' },
      ],
      [
        { text: '📋 Все программы', callback_data: 'nav_programs' },
        { text: '🏠 В начало', callback_data: 'nav_start' },
      ],
    );
    const card = formatProgram({ ...display, description: display.description?.slice(0, 1000), schedule: display.schedule?.slice(0, 900) });
    await this.showScreen(chatId, card, rows, messageId);
  }

  async showProgramsByType(chatId: number, type: string): Promise<void> {
    await this.showPrograms(chatId, Object.prototype.hasOwnProperty.call(formats, type) ? type : 'all');
  }

  private async showScreen(
    chatId: number, text: string, rows: TelegramBot.InlineKeyboardButton[][], messageId?: number,
  ): Promise<void> {
    const options = { parse_mode: 'HTML' as const, reply_markup: { inline_keyboard: rows } };
    if (messageId) {
      try {
        await this.bot.editMessageText(text, { ...options, chat_id: chatId, message_id: messageId });
        return;
      } catch {
        // Some older messages can no longer be edited.
      }
    }
    await this.bot.sendMessage(chatId, text, options);
  }
}
