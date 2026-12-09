import type TelegramBot from 'node-telegram-bot-api';
import type { TelegramClient } from '../bot/telegramClient';
import { BookingService } from '../database/services/BookingService';
import { ApplicationService } from '../database/services/ApplicationService';
import { UserService } from '../database/services/UserService';
import { ProgramService } from '../database/services/ProgramService';
import { BookingWithRelations } from '../database/models/Booking';
import { formatStudioDeadline, isLatePayment, isUpcomingSession, paymentState, studioDate } from '../utils/bookingRules';
import { escapeHtml, formatCurrency, formatDate, formatStoredSchedule } from '../utils/formatters';
import { buttonLabel, pageButtons } from '../utils/keyboards';

const PAGE_SIZE = 4;
const BOOKING_BATCH_SIZE = 16;
type SessionDate = { id: number; session_date: string; session_time: string };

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
    let text = tab === 'bookings' ? '📅 <b>Мои занятия</b>\n\n' : '💳 <b>Брони и заявки</b>\n\n';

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
        text += `<b>${escapeHtml(buttonLabel(app.programs?.title || 'Занятие', 100))}</b>\n🆔 Заявка #${app.id} · ${formatCurrency(app.amount)}\n${status}\n\n`;
        if (state !== 'closed') {
          rows.push([{ text: state === 'reserved' ? `К оплате · №${app.id}` : `Открыть · №${app.id}`,
            callback_data: `payment_open_${app.id}` }]);
        }
      }
      const navigation = pageButtons(page, applications.length > PAGE_SIZE, 'mine_applications_');
      if (navigation.length) rows.push(navigation);
      rows.push([{ text: '📅 Мои занятия', callback_data: 'mine_bookings_0' }]);
    } else {
      const [cards, pending] = user ? await Promise.all([
        this.getActiveCards(user.id, page),
        page === 0 ? this.applicationService.getUserApplications(user.id, 0, PAGE_SIZE, true) : [],
      ]) : [[], []];
      if (page > 0 && !cards.length) {
        await this.showMyBookings(chatId, telegramId, tab, 0, messageId);
        return;
      }
      if (!cards.length && !pending.length) {
        text = '📭 <b>У тебя пока нет записей</b>\n\nХочешь записаться?';
        rows.push([{ text: '💃 Записаться', callback_data: 'nav_programs' }]);
      } else {
        text += cards.slice(0, PAGE_SIZE).join('');
        if (pending.length) {
          text += '⏳ <b>Ожидают подтверждения:</b>\n\n';
          for (const app of pending.slice(0, PAGE_SIZE)) {
            const state = paymentState(app);
            if (state !== 'review' && state !== 'reserved') continue;
            text += `🎫 <b>${escapeHtml(buttonLabel(app.programs?.title || 'Занятие', 100))}</b>\n` +
              `💰 ${formatCurrency(app.amount)}\n🆔 Заявка #${app.id}\n` +
              (state === 'reserved' && app.payment_hold_until
                ? `⏳ К оплате до ${formatStudioDeadline(app.payment_hold_until)}\n\n` : '\n');
            rows.push([{ text: `💳 Открыть заявку №${app.id}`, callback_data: `payment_open_${app.id}` }]);
          }
        }
        text += '💛 Если есть вопросы — просто напиши Ане';
        rows.push([{ text: '💃 Записаться ещё', callback_data: 'nav_programs' }]);
      }
      const navigation = pageButtons(page, cards.length > PAGE_SIZE, 'mine_bookings_');
      if (navigation.length) rows.push(navigation);
      rows.push([{ text: '💳 Брони и заявки', callback_data: 'mine_applications_0' }]);
    }
    rows.push(
      [{ text: '💬 Написать Ане', url: 'https://t.me/anv_karelina' }],
      [{ text: '🏠 В меню', callback_data: 'nav_start' }],
    );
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

  private async getActiveCards(userId: number, page: number): Promise<string[]> {
    const cards: string[] = [];
    const programsSeen = new Set<string>();
    const schedules = new Map<number, SessionDate[]>();
    const first = page * PAGE_SIZE;
    const last = first + PAGE_SIZE + 1;
    for (let batch = 0; cards.length < last; batch++) {
      const bookings = await this.bookingService.getByUserId(userId, batch, BOOKING_BATCH_SIZE);
      for (const booking of bookings.slice(0, BOOKING_BATCH_SIZE)) {
        const program = booking.programs;
        if (!program || program.status !== 'active' || (program.end_date && program.end_date < studioDate())) continue;
        const ids = booking.session_id ? [booking.session_id] : booking.application?.session_ids ?? [];
        const key = `${booking.program_id}:${[...ids].sort((a, b) => a - b).join(',')}`;
        if (programsSeen.has(key)) continue;
        let sessions = schedules.get(booking.program_id);
        if (!sessions) {
          sessions = await this.programService.getSessions(booking.program_id);
          schedules.set(booking.program_id, sessions);
        }
        const selected = ids.length ? sessions.filter(session => ids.includes(session.id)) : sessions;
        const upcoming = selected.filter(isUpcomingSession);
        if (selected.length && !upcoming.length) continue;
        if (!selected.length && program.type === 'intensive' && program.start_date &&
            program.start_date < studioDate() && !program.end_date) continue;

        programsSeen.add(key);
        const dates = ids.length ? selected : program.type === 'open_group' ? [] : upcoming;
        cards.push(this.bookingCard(booking, dates));
        if (cards.length === last) break;
      }
      if (bookings.length <= BOOKING_BATCH_SIZE) break;
    }
    return cards.slice(first);
  }

  private bookingCard(booking: BookingWithRelations, dates: SessionDate[]): string {
    const program = booking.programs;
    let text = `💃 <b>${escapeHtml(buttonLabel(program?.title || 'Занятие', 100))}</b>\n`;
    if (program?.group_link && /^https:\/\/t\.me\//i.test(program.group_link)) {
      text += `🔗 <b>Чат группы:</b> <a href="${escapeHtml(program.group_link)}">перейти</a>\n`;
    }
    const formatSession = (date: SessionDate) => `${formatDate(date.session_date)} — ${escapeHtml(date.session_time)}`;
    if (booking.session_id) {
      text += `📅 ${dates[0] ? formatSession(dates[0]) : 'Дата занятия уточняется'}\n`;
    } else if (dates.length) {
      const label = program?.type === 'open_group' ? 'Ваши занятия:' : 'Ближайшие занятия:';
      const visibleDates = dates.slice(0, 4).map(date => `• ${formatSession(date)}`).join('\n');
      text += `📅 <b>${label}</b>\n${visibleDates}\n`;
    } else {
      text += `📅 ${formatStoredSchedule(program?.schedule) || 'Расписание уточняется'}\n`;
    }
    return text + `💰 <b>Оплачено:</b> ${formatCurrency(booking.amount)}\n\n`;
  }
}
