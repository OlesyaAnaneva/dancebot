import type TelegramBot from 'node-telegram-bot-api';
import type { TelegramClient } from '../bot/telegramClient';
import { BookingService } from '../database/services/BookingService';
import { ApplicationService } from '../database/services/ApplicationService';
import { UserService } from '../database/services/UserService';
import { ProgramService } from '../database/services/ProgramService';
import { BookingWithRelations } from '../database/models/Booking';
import { formatStudioDeadline, isLatePayment, isUpcomingSession, paymentState } from '../utils/bookingRules';
import { escapeHtml, formatCurrency, formatDate } from '../utils/formatters';
import { buttonLabel, pageButtons } from '../utils/keyboards';

const PAGE_SIZE = 4;

export class MyBookingsHandler {
  constructor(
    private bot: TelegramClient,
    private bookingService: BookingService,
    private applicationService: ApplicationService,
    private userService: UserService,
    private programService: ProgramService,
  ) {}

  async showMyBookings(
    chatId: number, telegramId: number, tab: 'bookings' | 'applications' = 'bookings', page = 0, messageId?: number,
  ): Promise<void> {
    if (chatId !== telegramId) return;
    const user = await this.userService.getByTelegramId(telegramId);
    const rows: TelegramBot.InlineKeyboardButton[][] = [];
    let text = tab === 'bookings' ? '🎟 <b>Мои занятия</b>\n\n' : '💳 <b>Брони и заявки</b>\n\n';

    if (tab === 'applications') {
      const applications = user ? await this.applicationService.getUserApplications(user.id, page, PAGE_SIZE) : [];
      if (page > 0 && !applications.length) {
        await this.showMyBookings(chatId, telegramId, tab, 0, messageId);
        return;
      }
      if (!applications.length) text += 'Здесь появятся брони к оплате и заявки, которые Аня проверяет.';
      for (const app of applications.slice(0, PAGE_SIZE)) {
        const state = paymentState(app);
        const status = state === 'reserved' && app.payment_hold_until
          ? `К оплате до ${formatStudioDeadline(app.payment_hold_until)}`
          : state === 'review'
            ? (isLatePayment(app) ? 'Перевод на проверке · после срока' : 'Перевод на проверке')
            : state === 'expired' ? 'Время брони вышло' : 'Закрыта';
        text += `<b>${escapeHtml(buttonLabel(app.programs?.title || 'Занятие', 100))}</b>\n№${app.id} · ${formatCurrency(app.amount)}\n${status}\n\n`;
        if (state !== 'closed') {
          rows.push([{ text: state === 'reserved' ? `К оплате · №${app.id}` : `Открыть · №${app.id}`,
            callback_data: `payment_open_${app.id}` }]);
        }
      }
      const navigation = pageButtons(page, applications.length > PAGE_SIZE, 'mine_applications_');
      if (navigation.length) rows.push(navigation);
      rows.push([{ text: 'Подтверждённые занятия', callback_data: 'mine_bookings_0' }]);
    } else {
      const bookings = user ? await this.bookingService.getByUserId(user.id, page, PAGE_SIZE) : [];
      if (page > 0 && !bookings.length) {
        await this.showMyBookings(chatId, telegramId, tab, 0, messageId);
        return;
      }
      if (!bookings.length) text += 'Подтверждённых занятий пока нет. Если ты уже отправила заявку, её статус есть в разделе «Брони и заявки».';
      const cards = await Promise.all(bookings.slice(0, PAGE_SIZE).map(booking => this.bookingCard(booking)));
      for (const card of cards) {
        text += card.text;
        if (card.groupLink) rows.push([{ text: 'Открыть чат занятия', url: card.groupLink }]);
      }
      const navigation = pageButtons(page, bookings.length > PAGE_SIZE, 'mine_bookings_');
      if (navigation.length) rows.push(navigation);
      rows.push([{ text: 'Брони и заявки', callback_data: 'mine_applications_0' }]);
    }
    rows.push([{ text: 'Выбрать занятие', callback_data: 'nav_programs' }, { text: '← Меню', callback_data: 'nav_start' }]);
    const options = { parse_mode: 'HTML' as const, reply_markup: { inline_keyboard: rows } };
    if (messageId) {
      try {
        await this.bot.editMessageText(text, { ...options, chat_id: chatId, message_id: messageId });
        return;
      } catch {
        // A fresh screen is useful if the previous message is no longer editable.
      }
    }
    await this.bot.sendMessage(chatId, text, options);
  }

  private async bookingCard(booking: BookingWithRelations): Promise<{ text: string; groupLink?: string }> {
    const program = booking.programs;
    let dates: { session_date: string; session_time: string }[] = [];
    if (booking.session_id) {
      const sessions = await this.programService.getSessions(booking.program_id);
      dates = sessions.filter(session => session.id === booking.session_id);
    } else if (program?.type === 'open_group') {
      const selected = await this.bookingService.getBookingSessions(booking.id);
      for (const relation of selected ?? []) {
        const session = Array.isArray(relation.program_sessions) ? relation.program_sessions[0] : relation.program_sessions;
        if (session) dates.push(session);
      }
    } else {
      dates = (await this.programService.getUpcomingSessionsByProgram(booking.program_id)).filter(isUpcomingSession).slice(0, 4);
    }
    const schedule = dates.length
      ? dates.sort((left, right) => left.session_date.localeCompare(right.session_date) ||
        left.session_time.localeCompare(right.session_time))
        .map(date => `• ${formatDate(date.session_date)} — ${escapeHtml(date.session_time)}`).join('\n')
      : escapeHtml(program?.schedule?.slice(0, 350) || 'Расписание уточняется');
    return {
      text: `✅ <b>${escapeHtml(buttonLabel(program?.title || 'Занятие', 100))}</b>\n${schedule}\nОплачено ${formatCurrency(booking.amount)}\n\n`,
      groupLink: program?.group_link && /^https:\/\/t\.me\//i.test(program.group_link) ? program.group_link : undefined,
    };
  }
}
