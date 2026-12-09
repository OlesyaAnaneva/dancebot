import type TelegramBot from 'node-telegram-bot-api';
import type { TelegramClient } from '../bot/telegramClient';
import { ApplicationService } from '../database/services/ApplicationService';
import { AvailableSession, ProgramService } from '../database/services/ProgramService';
import { UserService } from '../database/services/UserService';
import { NotificationService } from '../database/services/NotificationService';
import { escapeHtml, formatCurrency, formatDate, formatSchedule, formatStoredSchedule } from '../utils/formatters';
import { BookingService } from '../database/services/BookingService';
import { Program } from '../database/models/Program';
import { bookingErrorMessage, formatStudioDeadline, isLatePayment, isProgramOpen, isUpcomingSession, paymentState } from '../utils/bookingRules';
import { Application } from '../database/models/Application';
import { isTelegramId } from '../utils/telegramIdentity';
import { config } from '../config';

const contactKeyboard: TelegramBot.ReplyKeyboardMarkup = {
  keyboard: [[{ text: '📱 Отправить номер', request_contact: true }]],
  resize_keyboard: true,
  one_time_keyboard: true,
};

// Простая система состояний в памяти (можно заменить на Redis)
interface BookingSession {
  chatId: number;
  programId: number;
  step: 'option' | 'contact' | 'notes' | 'choose_date' | 'choose_dates_full';
  optionMessageId?: number;
  pickerMessageId?: number;
  datesPage?: number;
  notesMessageId?: number;
  contactMessageId?: number;
  data: {
    userId?: number;
    notes?: string;
    selectedOption?: 'single' | 'full';
    sessionId?: number;
    selectedSessions?: number[]; // ✅ выбранные занятия
  };
}

export class BookingHandler {
  private sessions = new Map<number, BookingSession>();

  constructor(
    private bot: TelegramClient,
    private applicationService: ApplicationService,
    private programService: ProgramService,
    private userService: UserService,
    private notificationService: NotificationService,
    private bookingService: BookingService 

  ) { }

  async startBooking(chatId: number, programId: number, user: TelegramBot.User): Promise<void> {
    this.sessions.delete(chatId);

    try {
      const program = await this.programService.getById(programId);
      if (!program) {
        await this.bot.sendMessage(chatId, '❌ Программа не найдена');
        return;
      }

      // ✅ ПРОВЕРКА 1: программа должна быть активной
      if (!isProgramOpen(program)) {
        await this.bot.sendMessage(
          chatId,
          '⚠️ Эта программа уже завершена или неактивна.\n\n' +
          'Пожалуйста, выберите актуальное расписание из главного меню (/start).'
        );
        return;
      }

      // ✅ ПРОВЕРКА 2: пользователь ещё не записан на эту программу
      const dbUser = await this.userService.getOrCreate(user);

      // 🛡️ ЗАЩИТА ОТ NULL: если пользователя по какой-то причине не удалось получить/создать
      if (!dbUser) {
        console.error(`[Booking] Не удалось получить dbUser для telegram_id: ${user.id}`);
        await this.bot.sendMessage(
          chatId,
          '❌ Не удалось обработать ваш профиль. Попробуйте начать с команды /start или напишите Ане.'
        );
        return;
      }

      // Теперь TypeScript знает, что dbUser точно существует, и ошибка исчезнет
      const alreadyBooked = await this.bookingService.hasActiveBooking(dbUser.id, program.id);

      if (alreadyBooked) {
        await this.bot.sendMessage(
          chatId,
          `💫 Вы уже записаны на программу «${program.title}».\n\n` +
          `Проверить свои записи можно в разделе "📅 Мои занятия".\n` +
          `Если нужна другая программа — вернитесь в главное меню (/start).`
        );
        return;
      }

      if (program.type === 'individual') {
        await this.handleIndividualBooking(chatId, program, user);
        return;
      }

      const existing = await this.applicationService.getOpenForProgram(dbUser.id, program.id);
      if (existing) {
        await this.showPaymentCard(chatId, existing, program.title, program.schedule);
        return;
      }
      if (program.type !== 'open_group' && program.current_participants >= program.max_participants) {
        await this.bot.sendMessage(
          chatId,
          '😔 Все места заняты. Вы можете записаться на другую программу'
        );
        return;
      }

      this.sessions.set(chatId, {
        chatId,
        programId,
        step: program.type === 'open_group' ? 'option' : 'contact',
        data: {
          userId: user.id
        }
      });

      if (program.type === 'open_group') {
        await this.showOpenGroupOptions(chatId, program);
      } else {
        await this.askForContact(chatId, program);
      }
    } catch {
      console.error('Could not start booking');
      await this.bot.sendMessage(chatId, '❌ Ошибка при начале записи');
    }
  }

  private async showOpenGroupOptions(chatId: number, program: Program): Promise<void> {
    const session = this.sessions.get(chatId);
    if (!session) return;
    const dates = (await this.programService.getSessionAvailability(program.id))
      .filter(date => isUpcomingSession(date) && date.free_places > 0);
    const options: TelegramBot.InlineKeyboardButton[] = [];
    let text = '🎪 <b>Открытая группа</b>\n\nВыберите вариант участия:\n\n';
    if (program.price > 0) {
      options.push({ text: '✅ 4 занятия', callback_data: `option_full_${program.id}` });
      text += `1. <b>4 занятия (полный цикл)</b>\n   • Стоимость: ${formatCurrency(program.price)}\n\n`;
    }
    if (program.single_price && program.single_price > 0) {
      options.push({ text: '🎫 Разовое', callback_data: `option_single_${program.id}` });
      text += `${options.length}. <b>Разовое посещение</b>\n   • Стоимость: ${formatCurrency(program.single_price)}`;
    }
    const rows = options.length ? [options] : [];
    rows.push([{ text: '❌ Отмена', callback_data: 'booking_cancel' }]);
    const message = await this.bot.sendMessage(chatId, text.trimEnd(), {
      parse_mode: 'HTML', reply_markup: { inline_keyboard: rows },
    });
    session.optionMessageId = message.message_id;
  }

  private async askForContact(chatId: number, program: Program): Promise<void> {
    // Determine display price (for open_group, respect selectedOption if present in session)
    const session = this.sessions.get(chatId);
    let displayPrice = program.price;
    if (program.type === 'open_group' && session && session.data.selectedOption === 'single' && program.single_price) {
      displayPrice = program.single_price;
    }

    const title = `📝 <b>Запись на программу</b>\n\n<b>${escapeHtml(program.title)}</b>\n💰 <b>Стоимость:</b> ${formatCurrency(displayPrice)}`;
    const user = await this.userService.getByTelegramId(chatId);
    if (session && user?.phone_verified_at && user.phone) {
      const message = await this.bot.sendMessage(chatId, `${title}\n\nКакой номер оставить Ане для связи?`, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [
          [{ text: `✅ Использовать номер •••• ${user.phone.slice(-4)}`, callback_data: 'booking_phone_saved' }],
          [{ text: '📱 Отправить другой номер', callback_data: 'booking_phone_new' }],
          [{ text: '❌ Отмена', callback_data: 'booking_cancel' }],
        ] },
      });
      session.contactMessageId = message.message_id;
      return;
    }
    await this.showContactKeyboard(chatId, title);
  }

  private async showContactKeyboard(chatId: number, title?: string): Promise<void> {
    await this.bot.sendMessage(chatId, (title ? `${title}\n\n` : '') +
      '👇 <b>Важно!</b> Пожалуйста, нажмите кнопку <b>«📱 Отправить номер»</b> ниже.\n' +
      'Если вы введёте номер вручную, бот не сможет продолжить.\n\n' +
      '⚠️ <i>Нажимая «Отправить номер», вы соглашаетесь на обработку персональных данных.</i>', { parse_mode: 'HTML', reply_markup: contactKeyboard });
  }

  async useSavedPhone(chatId: number, messageId: number, useSaved: boolean): Promise<void> {
    const session = this.sessions.get(chatId);
    if (!session || session.step !== 'contact' || session.contactMessageId !== messageId) return;
    const user = useSaved ? await this.userService.getByTelegramId(chatId) : undefined;
    if (user?.phone_verified_at && user.phone) {
      await this.showNotesPrompt(session);
    } else {
      await this.showContactKeyboard(chatId);
    }
    session.contactMessageId = undefined;
    await this.bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
      chat_id: chatId, message_id: messageId,
    }).catch(() => undefined);
  }

  async handleContact(chatId: number, contact: TelegramBot.Contact, user: TelegramBot.User): Promise<void> {
    const session = this.sessions.get(chatId);
    if (!session || session.step !== 'contact' || session.data.userId !== user.id) return;
    if (contact.user_id !== user.id || !await this.userService.updatePhone(user.id, contact.phone_number)) {
      await this.bot.sendMessage(
        chatId,
        'Не удалось сохранить номер. Отправьте свой контакт кнопкой «📱 Отправить номер».',
        { reply_markup: contactKeyboard }
      );
      return;
    }
    await this.showNotesPrompt(session);
  }

  private async showNotesPrompt(session: BookingSession): Promise<void> {
    const chatId = session.chatId;
    await this.bot.sendMessage(chatId, '✅ Номер сохранён.', {
      reply_markup: { remove_keyboard: true },
    });
    const prompt = await this.bot.sendMessage(
      chatId,
      `📝 <b>Пара нюансов</b>\n\n` +
      'Будет круто, если напишешь:\n' +
      '🩹 травмы или ограничения\n' +
      '🎯 цель на занятие\n\n' +
      '👇 это не обязательно, но очень помогает 💛',
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '✅ Нет, всё отлично', callback_data: 'notes_skip' }]
          ]
        }
      }
    );
    session.notesMessageId = prompt.message_id;
    session.step = 'notes';
  }

  async handleMessage(chatId: number, text: string, user?: TelegramBot.User): Promise<void> {
    const session = this.sessions.get(chatId);
    if (!session || !user) return;

    if (session.step === 'notes') {
      await this.handleNotes(chatId, text);
    } else if (session.step === 'contact') {
      await this.bot.sendMessage(chatId, 'Чтобы продолжить, отправь свой контакт кнопкой ниже.', { reply_markup: contactKeyboard });
    }
  }

  async handleNotes(chatId: number, notes: string, messageId?: number): Promise<void> {
    const session = this.sessions.get(chatId);
    if (!session || session.step !== 'notes' || (messageId !== undefined && session.notesMessageId !== messageId)) return;
    try {
      const [program, user] = await Promise.all([
        this.programService.getById(session.programId), this.userService.getByTelegramId(chatId),
      ]);
      if (!program || !isProgramOpen(program)) {
        await this.sendBookingProblem(chatId, 'Это занятие уже закрыто для записи.');
        return;
      }
      const amount = session.data.selectedOption === 'single' ? program.single_price : program.price;
      if (!amount || !user?.phone) {
        await this.sendBookingProblem(chatId, 'Не удалось подготовить бронь. Попробуй заново или напиши Ане.');
        return;
      }
      const reservation = await this.applicationService.reserve({
        program_id: program.id,
        user_id: user.id,
        user_name: user.first_name || 'Ученица',
        user_phone: user.phone,
        payment_method: 'tinkoff',
        user_notes: notes === 'нет' ? '' : notes.trim().slice(0, 1000),
        session_id: session.data.selectedOption === 'single' ? session.data.sessionId : null,
        session_ids: session.data.selectedOption === 'full' ? session.data.selectedSessions : null,
        amount,
        status: 'pending',
      });
      this.sessions.delete(chatId);
      if (session.notesMessageId) {
        await this.bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
          chat_id: chatId, message_id: session.notesMessageId,
        }).catch(() => undefined);
      }
      await this.showPaymentCard(chatId, reservation, program.title, program.schedule);
    } catch (error) {
      const message = bookingErrorMessage(error);
      if (!message) console.error('Could not reserve a booking');
      await this.sendBookingProblem(chatId, message || 'Не удалось открыть бронь. Проверь «Мои занятия» или попробуй снова.');
    }
  }

  async handleReservation(
    chatId: number, applicationId: number, action: 'open' | 'report' | 'cancel' | 'release',
  ): Promise<void> {
    const user = await this.userService.getByTelegramId(chatId);
    const app = user && await this.applicationService.getForUser(applicationId, user.id);
    if (!user || !app) {
      await this.sendBookingProblem(chatId, 'Заявка не найдена. Открой свои записи.');
      return;
    }
    const title = app.programs?.title || 'Занятие';
    const schedule = app.programs?.schedule;
    if (action === 'open') {
      await this.showPaymentCard(chatId, app, title, schedule);
      return;
    }
    if (action === 'cancel' || action === 'release') {
      if (!['reserved', 'expired'].includes(paymentState(app))) {
        await this.showPaymentCard(chatId, app, title, schedule);
        return;
      }
      if (action === 'cancel') {
        await this.bot.sendMessage(chatId, `Отменить бронь №${app.id}? Если ты уже перевела деньги, отметь перевод в карточке брони.`, {
          reply_markup: { inline_keyboard: [
            [{ text: 'Да, отменить бронь', callback_data: `payment_release_${app.id}` }],
            [{ text: '← К брони', callback_data: `payment_open_${app.id}` }],
          ] },
        });
      } else if (await this.applicationService.releaseReservation(app.id, user.id)) {
        await this.bot.sendMessage(chatId, 'Бронь отменена. Можно выбрать другое занятие.', {
          reply_markup: { inline_keyboard: [[{ text: '💃 Записаться', callback_data: 'nav_programs' }]] },
        });
      } else {
        await this.sendBookingProblem(chatId, 'Статус заявки изменился. Посмотри его в «Моих занятиях».');
      }
      return;
    }
    if (!['reserved', 'expired'].includes(paymentState(app))) {
      await this.showPaymentCard(chatId, app, title, schedule);
      return;
    }
    try {
      const { application, changed } = await this.applicationService.reportPayment(app.id, user.id);
      if (changed) {
        await this.notificationService.sendNewApplication(application, {
          programTitle: title,
          userName: application.user_name,
          telegramUsername: user.username,
          phone: application.user_phone,
        }).catch(() => console.error('Could not send application notification'));
      }
      await this.showPaymentCard(chatId, application, title, schedule);
    } catch (error) {
      const message = bookingErrorMessage(error);
      if (!message) console.error('Could not report payment');
      await this.sendBookingProblem(chatId, message || 'Не удалось отметить перевод. Открой бронь в «Моих занятиях» и попробуй снова.');
    }
  }

  private async showPaymentCard(chatId: number, app: Application, title: string, schedule?: string): Promise<void> {
    const state = paymentState(app);
    const rows: TelegramBot.InlineKeyboardButton[][] = [];
    let text = state === 'reserved' ? '💳 <b>Как оплатить занятие</b>\n\n' : '';
    text += `💃 <b>${escapeHtml(title)}</b>\n🆔 Бронь №${app.id}\n💰 <b>Стоимость:</b> ${formatCurrency(app.amount)}\n\n`;
    if (state === 'reserved' || state === 'expired') {
      const selected = app.session_id ? [app.session_id] : app.session_ids ?? [];
      if (selected.length) {
        const dates = (await this.programService.getSessions(app.program_id)).filter(date => selected.includes(date.id));
        if (dates.length) {
          text += dates.map(date => `• ${formatDate(date.session_date)} — ${escapeHtml(date.session_time)}`).join('\n') + '\n\n';
        }
      }
      const timetable = formatStoredSchedule(schedule);
      if (!selected.length && timetable) {
        text += `📅 <b>Расписание:</b>\n${timetable}\n\n`;
      }
      if (state === 'reserved' && app.payment_hold_until) {
        text += 'Оплатить можно <b>любым удобным способом</b> — переводом по реквизитам ниже 👇\n\n' +
          `<b>Получатель:</b>\n${escapeHtml(config.anna.name)}\n\n` +
          '<b>Способы оплаты:</b>\n' +
          `📞 <b>По номеру телефона:</b> <code>${escapeHtml(config.anna.phone)}</code> (на ТБанк)\n\n` +
          'Ваша заявка автоматически попадёт к Ане — она проверит оплату и подтвердит запись.\n\n' +
          `⏳ <b>Место удерживается до ${formatStudioDeadline(app.payment_hold_until)}</b>\n` +
          'После оплаты нажмите кнопку ниже до указанного времени 👇';
        rows.push([{ text: '✅ Я оплатил(а)', callback_data: `payment_report_${app.id}` }]);
        rows.push([{ text: '❌ Отменить запись', callback_data: `payment_cancel_${app.id}` }]);
      } else {
        text += 'Время брони вышло, место могло освободиться. Если ты уже перевела деньги, сообщи об этом Ане.';
        rows.push([{ text: '✅ Я уже оплатил(а)', callback_data: `payment_report_${app.id}` }]);
      }
    } else if (state === 'review') {
      text += isLatePayment(app)
        ? '⏳ Аня проверит перевод. Отметка пришла после окончания брони, поэтому место ещё нужно уточнить.'
        : '🎉 <b>Заявка отправлена!</b>\n\n' +
          '<b>Что дальше:</b>\n' +
          '1. Аня проверит вашу заявку\n2. Подтвердит оплату\n3. Отправит подтверждение записи';
    } else {
      text += state === 'confirmed' ? '✅ Запись подтверждена. Даты и адрес смотри в «Моих занятиях».' : 'Бронь закрыта.';
    }
    rows.push(state === 'confirmed'
      ? [{ text: '📅 Мои занятия', callback_data: 'nav_my_bookings' }]
      : [{ text: '💳 Брони и заявки', callback_data: 'mine_applications_0' }]);
    rows.push([{ text: '💬 Написать Ане', url: 'https://t.me/anv_karelina' }]);
    await this.bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } });
  }

  async confirmBooking(chatId: number): Promise<void> {
    await this.sendBookingProblem(chatId, 'Эта кнопка из старой версии. Если ты уже перевела деньги, напиши Ане.');
  }

  private async sendBookingProblem(chatId: number, text: string): Promise<void> {
    await this.bot.sendMessage(chatId, text, {
      reply_markup: { inline_keyboard: [
        [{ text: '📅 Мои занятия', callback_data: 'nav_my_bookings' }],
        [{ text: '💃 Посмотреть программы', callback_data: 'nav_programs' }],
        [{ text: '💬 Написать Ане', url: 'https://t.me/anv_karelina' }],
      ] },
    });
  }

  async cancelBooking(chatId: number, messageId: number): Promise<void> {
    const session = this.sessions.get(chatId);
    if (!session) return;
    const activeButtons = {
      option: session.optionMessageId,
      choose_date: session.pickerMessageId,
      choose_dates_full: session.pickerMessageId,
      contact: session.contactMessageId,
      notes: undefined,
    };
    if (activeButtons[session.step] !== messageId) return;
    this.sessions.delete(chatId);
    await this.bot.sendMessage(
      chatId,
      '❌ Запись отменена\n\n' +
      'Если передумаете — всегда можно начать заново! 💫',
      {
        reply_markup: {
          inline_keyboard: [[
            { text: '💃 Посмотреть программы', callback_data: 'nav_programs' },
            { text: '🏠 В начало', callback_data: 'nav_start' }
          ]]
        }
      }
    );
  }


  async selectOpenGroupOption(chatId: number, option: 'single' | 'full', programId: number, messageId: number) {
    const session = this.sessions.get(chatId);
    if (!session || session.step !== 'option' || session.programId !== programId || session.optionMessageId !== messageId) return;
    const program = await this.programService.getById(programId);
    if (!program || !isProgramOpen(program) || (option === 'single' && !program.single_price)) {
      await this.sendBookingProblem(chatId, 'Этот вариант уже недоступен.');
      return;
    }
    const dates = await this.getPickerDates(session);
    if (dates.filter(date => date.free_places > 0).length < (option === 'full' ? 4 : 1)) {
      await this.showOpenGroupOptions(chatId, program);
      return;
    }
    await this.renderDatePicker(session, dates, option, 0, false);
    session.data.selectedOption = option;
    session.step = option === 'full' ? 'choose_dates_full' : 'choose_date';
  }

  private async getPickerDates(session: BookingSession): Promise<AvailableSession[]> {
    return (await this.programService.getSessionAvailability(session.programId)).filter(isUpcomingSession);
  }

  private async renderDatePicker(
    session: BookingSession, dates: AvailableSession[], option: 'single' | 'full', page: number, edit: boolean,
  ): Promise<void> {
    const selected = session.data.selectedSessions ?? [];
    const visibleDates = dates.filter(date => date.free_places > 0 || selected.includes(date.id));
    const pageSize = 8;
    const lastPage = Math.max(0, Math.ceil(visibleDates.length / pageSize) - 1);
    const currentPage = Math.min(page, lastPage);
    const rows: TelegramBot.InlineKeyboardButton[][] = visibleDates
      .slice(currentPage * pageSize, (currentPage + 1) * pageSize)
      .map(date => [{
        text: `${option === 'single' ? '📅' : selected.includes(date.id) ? '✅' : '⬜'} ${formatDate(date.session_date)} — ${date.session_time.slice(0, 5)}${date.free_places ? '' : ' · занято'}`,
        callback_data: `${option === 'full' ? 'toggle_full' : 'single_date'}_${date.id}`,
      }]);
    if (lastPage > 0) {
      rows.push([
        ...(currentPage > 0 ? [{ text: '← Раньше', callback_data: `booking_dates_${currentPage - 1}` }] : []),
        ...(currentPage < lastPage ? [{ text: 'Позже →', callback_data: `booking_dates_${currentPage + 1}` }] : []),
      ]);
    }
    if (option === 'full' && selected.length === 4) {
      rows.push([{ text: '➡️ Продолжить', callback_data: 'full_done' }]);
    }
    rows.push([
      { text: '🔙 Назад', callback_data: 'booking_options_back' },
      { text: '❌ Отмена', callback_data: 'booking_cancel' },
    ]);
    const text = option === 'full'
      ? `📅 <b>Выберите ровно 4 занятия:</b>\n\nВыбрано: <b>${selected.length}/4</b>${selected.length ? '\n\n' +
        dates.filter(date => selected.includes(date.id))
          .map(date => `• ${formatDate(date.session_date)} · ${escapeHtml(date.session_time)}`).join('\n') : ''}`
      : '🎫 <b>Разовое занятие</b>\n\nВыберите дату занятия:';
    const options = { parse_mode: 'HTML' as const, reply_markup: { inline_keyboard: rows } };
    if (edit && session.pickerMessageId) {
      await this.bot.editMessageText(text, {
        ...options, chat_id: session.chatId, message_id: session.pickerMessageId,
      });
    } else {
      const message = await this.bot.sendMessage(session.chatId, text, options);
      session.pickerMessageId = message.message_id;
    }
    session.datesPage = currentPage;
  }

  async changeDatePage(chatId: number, page: number, messageId: number) {
    const session = this.sessions.get(chatId);
    if (!session || session.pickerMessageId !== messageId || session.datesPage === page ||
      (session.step !== 'choose_date' && session.step !== 'choose_dates_full')) return;
    const dates = await this.getPickerDates(session);
    await this.renderDatePicker(session, dates, session.step === 'choose_dates_full' ? 'full' : 'single', page, true);
  }

  async backToOptions(chatId: number, messageId: number) {
    const session = this.sessions.get(chatId);
    if (!session || session.pickerMessageId !== messageId ||
      (session.step !== 'choose_date' && session.step !== 'choose_dates_full')) return;
    const program = await this.programService.getById(session.programId);
    if (!program || !isProgramOpen(program)) {
      await this.sendBookingProblem(chatId, 'Это занятие уже закрыто для записи.');
      return;
    }
    await this.showOpenGroupOptions(chatId, program);
    session.step = 'option';
    session.pickerMessageId = undefined;
    session.data.selectedSessions = [];
    session.data.sessionId = undefined;
    await this.bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
      chat_id: chatId, message_id: messageId,
    }).catch(() => undefined);
  }

  async selectSingleLessonDate(chatId: number, sessionId: number, messageId: number) {
    const session = this.sessions.get(chatId);
    if (!session || session.step !== 'choose_date' || session.pickerMessageId !== messageId || !isTelegramId(sessionId)) return;
    const program = await this.programService.getById(session.programId);
    const dates = await this.getPickerDates(session);
    if (!program || !isProgramOpen(program) || !dates.some(date => date.id === sessionId && date.free_places > 0)) {
      await this.bot.sendMessage(chatId, 'Эта дата уже недоступна. Выбери другую.', {
        reply_markup: { inline_keyboard: [[{ text: '💃 Посмотреть программы', callback_data: 'nav_programs' }]] },
      });
      return;
    }
    session.data.sessionId = sessionId;
    await this.askForContact(chatId, program);
    session.step = 'contact';
    await this.bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
      chat_id: chatId, message_id: messageId,
    }).catch(() => undefined);
  }

  async toggleFullSession(chatId: number, sessionId: number, messageId: number) {
    const session = this.sessions.get(chatId);
    if (!session || session.step !== 'choose_dates_full' || session.pickerMessageId !== messageId || !isTelegramId(sessionId)) return;
    const selected = session.data.selectedSessions ?? [];
    const dates = await this.getPickerDates(session);
    session.data.selectedSessions = selected.filter(id => dates.some(date => date.id === id));
    if (selected.includes(sessionId)) {
      session.data.selectedSessions = session.data.selectedSessions.filter(id => id !== sessionId);
    } else if (session.data.selectedSessions.length >= 4) {
      await this.bot.sendMessage(chatId, 'Уже выбрано 4 даты. Сними отметку с одной даты, чтобы заменить её.');
      return;
    } else if (dates.some(date => date.id === sessionId && date.free_places > 0)) {
      session.data.selectedSessions.push(sessionId);
    } else {
      await this.bot.sendMessage(chatId, 'Эта дата уже занята. Выбери другую.');
      return;
    }
    await this.renderDatePicker(session, dates, 'full', session.datesPage ?? 0, true);
  }

  async finishFullBooking(chatId: number, messageId: number) {
    const session = this.sessions.get(chatId);
    if (!session || session.step !== 'choose_dates_full' || session.pickerMessageId !== messageId) return;
    const dates = await this.getPickerDates(session);
    const selected = session.data.selectedSessions ?? [];
    const program = await this.programService.getById(session.programId);
    if (!program || !isProgramOpen(program)) {
      await this.sendBookingProblem(chatId, 'Это занятие уже закрыто для записи.');
      return;
    }
    if (selected.length !== 4 || selected.some(id => !dates.some(date => date.id === id && date.free_places > 0))) {
      await this.bot.sendMessage(chatId, 'Проверь выбранные даты. Нужно четыре занятия со свободными местами.');
      return;
    }
    await this.askForContact(chatId, program);
    session.step = 'contact';
    await this.bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
      chat_id: chatId, message_id: messageId,
    }).catch(() => undefined);
  }

  private async handleIndividualBooking(chatId: number, program: any, user: TelegramBot.User) {
    // Получаем сессии из БД
    const sessions = await this.programService.getSessions(program.id);

    let scheduleText = '🗓️ *Расписание уточняется*\nНапиши Ане, чтобы согласовать удобное время 💫';

    if (sessions && sessions.length > 0) {
      // Фильтруем только будущие сессии
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const futureSessions = sessions.filter((session: any) => {
        const sessionDate = new Date(session.session_date);
        return sessionDate >= today;
      });

      if (futureSessions.length > 0) {
        // Сортируем по дате
        futureSessions.sort((a: any, b: any) =>
          new Date(a.session_date).getTime() - new Date(b.session_date).getTime()
        );

        // Форматируем даты красиво
        const formattedSessions = futureSessions.map((session: any) => {
          const date = new Date(session.session_date);

          // Формат: "9 февраля Пн 15:00–16:30"
          const day = date.getDate();
          const month = date.toLocaleDateString('ru-RU', { month: 'long' });
          const weekday = date.toLocaleDateString('ru-RU', { weekday: 'short' });

          return `• ${day} ${month} ${weekday} ${session.session_time}`;
        }).join('\n');

        scheduleText = formattedSessions;
      }
    } else if (program.schedule) {
      // Если нет конкретных сессий, используем общее расписание
      scheduleText = `*Общее расписание:*\n${formatSchedule(program.schedule)}`;
    }

    await this.bot.sendMessage(
      chatId,
      `👤 <b>Индивидуальное занятие с Аней</b>\n\n` +
      `✨ <i>Персональные тренировки требуют обсуждения деталей</i>\n\n` +
      `📅 <b>Свободные слоты:</b>\n` +
      `${scheduleText}\n\n` +
      `💬 <b>Что обсудим с Аней:</b>\n` +
      `• Удобные день и время\n` +
      `• Твои цели в танцах\n` +
      `• Предпочитаемый стиль\n` +
      `• Длительность занятия\n\n` +
      `💰 <b>Стоимость:</b> ${formatCurrency(program.price)}\n\n` +
      `👇 <b>Нажми кнопку, чтобы написать Ане:</b>`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: '💬 Написать Ане',
                url: 'https://t.me/anv_karelina'
              }
            ],
            [
              {
                text: '📅 Обновить расписание',
                callback_data: `program_${program.id}`
              },
              {
                text: '💃 Другие занятия',
                callback_data: 'nav_programs'
              }
            ]
          ]
        }
      }
    );
  }

  private async removeKeyboard(chatId: number): Promise<void> {
    try {
      await this.bot.sendMessage(chatId, 'Вернулись в меню.', { reply_markup: { remove_keyboard: true } });
    } catch (error) {
      console.error('Ошибка удаления клавиатуры:', error);
    }
  }

  async resetSession(chatId: number): Promise<void> {
    const wasAskingForContact = this.sessions.get(chatId)?.step === 'contact';
    this.sessions.delete(chatId);
    if (wasAskingForContact) await this.removeKeyboard(chatId);
  }

}




