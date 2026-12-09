import type TelegramBot from 'node-telegram-bot-api';
import type { TelegramClient } from '../bot/telegramClient';
import { ProgramService } from '../database/services/ProgramService';
import { Program } from '../database/models/Program';
import { escapeHtml, formatCurrency, formatDate, formatProgram } from '../utils/formatters';
import { buttonLabel, pageButtons } from '../utils/keyboards';
import { isProgramOpen } from '../utils/bookingRules';

const formats: Record<Program['type'], string> = {
  group: 'Групповые',
  open_group: 'Открытая группа',
  intensive: 'Интенсивы',
  individual: 'Индивидуальные',
};

export class ProgramsHandler {
  constructor(private bot: TelegramClient, private programService: ProgramService) {}

  async showPrograms(chatId: number, type = 'all', page = 0, messageId?: number): Promise<void> {
    const programs = (await this.programService.getAllActive()).filter(isProgramOpen);
    const availableTypes = Object.keys(formats).filter(format => programs.some(program => program.type === format));
    const programList = type === 'all' ? programs : programs.filter(program => program.type === type);
    const pageSize = 5;
    const currentPage = Math.min(page, Math.max(0, Math.ceil(programList.length / pageSize) - 1));
    const displayed = programList.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
    const rows: TelegramBot.InlineKeyboardButton[][] = displayed.map(program => [{
      text: buttonLabel(program.title, 42), callback_data: `program_${program.id}`,
    }]);
    const pagination = pageButtons(currentPage, (currentPage + 1) * pageSize < programList.length, `catalog_${type}_`);
    if (pagination.length) rows.push(pagination);
    if (type !== 'all') {
      rows.push([{ text: 'Все занятия', callback_data: 'catalog_all_0' }]);
    } else if (availableTypes.length > 1) {
      for (let i = 0; i < availableTypes.length; i += 2) {
        rows.push(availableTypes.slice(i, i + 2).map(format => ({
          text: formats[format as Program['type']], callback_data: `catalog_${format}_0`,
        })));
      }
    }
    rows.push([
      { text: '← Меню', callback_data: 'nav_start' },
      { text: 'Написать Ане', url: 'https://t.me/anv_karelina' },
    ]);
    const heading = type === 'all' ? 'Выбери занятие' : formats[type as Program['type']];
    const list = displayed.map(program => {
      const price = program.type === 'open_group' && program.single_price
        ? `от ${formatCurrency(Math.min(program.single_price, program.price))}`
        : formatCurrency(program.price);
      const date = program.start_date ? ` · ${formatDate(program.start_date)}` : '';
      return `<b>${escapeHtml(buttonLabel(program.title, 100))}</b>\n${formats[program.type] || 'Занятие'}${date} · ${price}`;
    }).join('\n\n');
    const text = `<b>${heading}</b>\n\n${list || 'Сейчас здесь нет открытых занятий.'}`;
    await this.showScreen(chatId, text, rows, messageId);
  }

  async showProgramDetails(chatId: number, programId: number, messageId?: number): Promise<void> {
    const program = await this.programService.getById(programId);
    if (!program || !isProgramOpen(program)) {
      await this.showScreen(chatId, 'Запись на это занятие закрыта.', [
        [{ text: '← Все занятия', callback_data: 'catalog_all_0' }],
      ], messageId);
      return;
    }
    const rows: TelegramBot.InlineKeyboardButton[][] = [];
    let display = program;
    if (program.type === 'individual') {
      rows.push([{ text: 'Договориться с Аней', url: 'https://t.me/anv_karelina' }]);
    } else if (program.type === 'open_group') {
      rows.push([{ text: 'Выбрать формат и даты', callback_data: `book_${programId}` }]);
    } else {
      const free = await this.programService.getAvailablePlaces(programId);
      display = { ...program, current_participants: Math.max(0, program.max_participants - free) };
      if (free > 0) rows.push([{ text: 'Записаться', callback_data: `book_${programId}` }]);
      else rows.push([{ text: 'Уточнить у Ани', url: 'https://t.me/anv_karelina' }]);
    }
    rows.push([
      { text: '← Все занятия', callback_data: 'catalog_all_0' },
      { text: 'Адрес студии', callback_data: 'nav_studio' },
    ]);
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
