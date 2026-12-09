import type TelegramBot from 'node-telegram-bot-api';
import type { TelegramClient } from '../bot/telegramClient';
import { AdminHandler } from './adminHandler';
import { BookingHandler } from './bookingHandler';
import { ProgramsHandler } from './programsHandler';
import { StartHandler } from './startHandler';
import { Logger } from '../utils/logger';
import { AdminAddProgramHandler } from './adminAddProgramHandler';
import { MyBookingsHandler } from './myBookingsHandler';
import { AdminGuideHandler } from './adminGuideHandler';
import { config } from '../config';
import { AdminService } from '../database/services/AdminService';
import { isPrivateChat, isTelegramId } from '../utils/telegramIdentity';
import { parsePage } from '../utils/bookingRules';
import { generateMainKeyboard } from '../utils/keyboards';

const adminAction = /^(?:admin_|broadcast_|guide_category_|guide_links_done$|add_|ind_|duration_|day_|time_|schedule_|intensive_days_|individual|int_time_|group_link_skip$)/;

export class CallbackHandler {
  constructor(
    private bot: TelegramClient,
    private adminHandler: AdminHandler,
    private bookingHandler: BookingHandler,
    private programsHandler: ProgramsHandler,
    private startHandler: StartHandler,
    private myBookingsHandler: MyBookingsHandler,
    private adminAddProgramHandler: AdminAddProgramHandler,
    private adminGuideHandler: AdminGuideHandler,
    private adminService: AdminService,
  ) { }

  async handle(query: TelegramBot.CallbackQuery): Promise<void> {
    const { id, data, message, from: user } = query;
    const allowed = Boolean(data && message && isPrivateChat(message.chat, user));
    const forbidden = allowed && adminAction.test(data!) && !this.adminService.isAdmin(user.id);
    await this.bot.answerCallbackQuery(id, forbidden ? { text: '⛔ Нет доступа' } : undefined).catch(() => undefined);
    if (!data || !message || !allowed || forbidden) return;
    const chatId = message.chat.id;

    try {
      const payment = /^payment_(open|report|cancel|release)_(\d+)$/.exec(data);
      if (payment && isTelegramId(Number(payment[2]))) {
        await this.bookingHandler.handleReservation(chatId, Number(payment[2]),
          payment[1] as 'open' | 'report' | 'cancel' | 'release');
        return;
      }
      const myPage = /^mine_(bookings|applications)_(\d+)$/.exec(data);
      const myPageNumber = myPage && parsePage(myPage[2]);
      if (myPage && myPageNumber !== null && myPageNumber !== undefined) {
        await this.myBookingsHandler.showMyBookings(chatId, user.id,
          myPage[1] as 'bookings' | 'applications', myPageNumber, message.message_id);
        return;
      }
      const catalog = /^catalog_(all|group|open_group|intensive|individual)_(\d+)$/.exec(data);
      const catalogPage = catalog && parsePage(catalog[2]);
      if (catalog && catalogPage !== null && catalogPage !== undefined) {
        await this.programsHandler.showPrograms(chatId, catalog[1], catalogPage, message.message_id);
        return;
      }
      const datePage = /^booking_dates_(\d+)$/.exec(data);
      const datePageNumber = datePage && parsePage(datePage[1]);
      if (datePage && datePageNumber !== null && datePageNumber !== undefined) {
        await this.bookingHandler.changeDatePage(chatId, datePageNumber, message.message_id);
        return;
      }
      if (data === 'booking_phone_saved' || data === 'booking_phone_new') {
        await this.bookingHandler.useSavedPhone(chatId, message.message_id, data === 'booking_phone_saved');
        return;
      }
      if (data === 'booking_options_back') {
        await this.bookingHandler.backToOptions(chatId, message.message_id);
        return;
      }

      if (data.startsWith('admin_guide_') || data.startsWith('guide_category_') || data === 'guide_links_done') {
        await this.adminGuideHandler.handleCallback(query);
        return;
      }

      if (data === 'show_phone_number') {
        await this.bot.sendMessage(
          chatId,
          `📞 <b>Телефон Анны:</b>\n${config.anna.phone}`,
          { parse_mode: 'HTML' }
        );
        return;
      }
      // Пользовательские гайды (просмотр)
      if (data.startsWith('guide_')) {
        const guideId = parseInt(data.replace('guide_', ''));
        if (!isNaN(guideId)) {
          console.log('📖 User guide callback:', guideId);
          await this.startHandler.showGuide(chatId, guideId);
        }
        return;
      }

      if (data === 'admin_broadcast' || data.startsWith('broadcast_')) {
        if (query.message?.chat.type === 'private') {
          await this.adminHandler.broadcast.handleCallback(chatId, query.from.id, data, query.message.message_id);
        }
        return;
      }

      const archive = /^admin_(delete|remove)_(\d+)$/.exec(data);
      if (archive && isTelegramId(Number(archive[2]))) {
        const programId = Number(archive[2]);
        if (archive[1] === 'delete') {
          await this.adminHandler.confirmHideProgram(chatId, programId, user.id, message.message_id);
        } else {
          await this.adminHandler.deleteProgramById(chatId, programId, user.id, message.message_id);
        }
        return;
      }

      if (data.startsWith("ind_") || data === "ind_days_done") {
        await this.adminAddProgramHandler.handleCallback(chatId, data);
        return;
      }

      // Пропустить заметки
      if (data === 'notes_skip') {
        await this.bookingHandler.handleNotes(chatId, 'нет', message.message_id);
        // await this.bot.answerCallbackQuery(query.id);
        return;
      }


      if (data.startsWith('admin_')) {
        await this.handleAdminCallback(chatId, data, query);
        return;
      }

      // ⏱ Выбор длительности занятия (только для индивидуалок)
      if (data.startsWith("duration_")) {
        await this.adminAddProgramHandler.handleCallback(chatId, data);
        return;
      }


      if (data.startsWith("single_date_")) {
        const sessionId = Number(data.replace("single_date_", ""));
        await this.bookingHandler.selectSingleLessonDate(chatId, sessionId, message.message_id);
        return;
      }


      if (data.startsWith("toggle_full_")) {
        const sessionId = Number(data.replace("toggle_full_", ""));
        await this.bookingHandler.toggleFullSession(chatId, sessionId, message.message_id);
        return;
      }

      if (data === "full_done") {
        await this.bookingHandler.finishFullBooking(chatId, message.message_id);
        return;
      }



      if (
        data.startsWith("add_") ||
        data.startsWith("day_") ||
        data.startsWith("time_") ||
        data.startsWith("schedule_") ||
        data.startsWith("intensive_days_") ||
        data.startsWith("individual") ||
        data.startsWith("int_time_") ||
        data === "group_link_skip"
      ) {
        await this.adminAddProgramHandler.handleCallback(chatId, data);
        return;
      }

      // if (/^admin_delete_\d+$/.test(data)) {
      //   const id = parseInt(data.replace("admin_delete_", ""));
      //   const userId = query.from.id;

      //   await this.adminHandler.deleteProgramById(chatId, id, userId);
      //   return;
      // }


      // Запись на программу
      if (data.startsWith('book_')) {
        const programId = Number(data.slice('book_'.length));
        if (isTelegramId(programId)) await this.bookingHandler.startBooking(chatId, programId, query.from);
        // await this.bot.answerCallbackQuery(query.id);
        return;
      }

      // Выбор варианта для открытой группы
      // if (data.startsWith('option_')) {
      //   const parts = data.replace('option_', '').split('_');
      //   const option = parts[0] as 'single' | 'full';
      //   const programId = parseInt(parts[1]);

      //   if (!isNaN(programId)) {
      //     await this.bookingHandler.handleOpenGroupOption(chatId, option, programId, query.from as TelegramBot.User);
      //   }

      //   await this.bot.answerCallbackQuery(query.id);
      //   return;
      // }

      const option = /^option_(single|full)_(\d+)$/.exec(data);
      if (option && isTelegramId(Number(option[2]))) {
        await this.bookingHandler.selectOpenGroupOption(chatId, option[1] as 'single' | 'full', Number(option[2]), message.message_id);
        return;
      }

      // 📅 Мои занятия
      if (data === "nav_my_bookings") {
        await this.myBookingsHandler.showMyBookings(chatId, query.from.id);
        return;
      }

      // 🗓 Расписание студии
      if (data === "nav_schedule") {
        await this.startHandler.handleNavigation(chatId, "schedule");
        return;
      }


      // Навигация
      if (data.startsWith('nav_')) {
        await this.handleNavigation(chatId, data);
        // await this.bot.answerCallbackQuery(query.id);
        return;
      }

      // Просмотр программы
      if (data.startsWith('program_')) {
        const programTypeOrId = data.replace('program_', '');

        // Проверяем, это ID программы или тип?
        const programId = Number(programTypeOrId);

        if (isTelegramId(programId)) {
          // Это конкретный ID программы
          await this.programsHandler.showProgramDetails(chatId, programId, message.message_id);
        } else {
          // Это тип программы (group, intensive, open_group, individual)
          await this.showProgramsByType(chatId, programTypeOrId);
        }

        // await this.bot.answerCallbackQuery(query.id);
        return;
      }

      // Обработка заявки
      if (data === 'booking_confirm') {
        await this.bookingHandler.confirmBooking(chatId);
        // await this.bot.answerCallbackQuery(query.id);
        return;
      }

      if (data === 'booking_cancel') {
        await this.bookingHandler.cancelBooking(chatId, message.message_id);
        // await this.bot.answerCallbackQuery(query.id);
        return;
      }

      if (data === 'ask_anna') {
        await this.startHandler.handleNavigation(chatId, 'contacts');
        return;
      }
      if (data.startsWith('type_')) {
        const format = data.slice(5).replace(/_header$/, '');
        await this.programsHandler.showProgramsByType(chatId, format === 'open' ? 'open_group' : format);
        return;
      }
      await this.bot.sendMessage(chatId, 'Этот раздел изменился. Открой нужное действие из меню.', {
        reply_markup: generateMainKeyboard(),
      });
    } catch (error) {
      console.error('Callback action failed');
      await this.bot.sendMessage(chatId, '❌ Не удалось выполнить действие. Попробуйте ещё раз.');
    }
  }

  private async handleAdminCallback(chatId: number, data: string, query: TelegramBot.CallbackQuery): Promise<void> {
    const userId = query.from.id;

    const messageId = query.message?.message_id;
    const queue = /^admin_queue_(\d+)$/.exec(data);
    const page = queue && parsePage(queue[1]);
    if (queue && page !== null && page !== undefined) {
      await this.adminHandler.showApplications(chatId, userId, page, messageId);
      return;
    }
    const application = /^admin_(application|confirm|reject|verify|decline)_(\d+)$/.exec(data);
    const applicationId = application && Number(application[2]);
    if (application && isTelegramId(applicationId)) {
      switch (application[1]) {
        case 'application':
          await this.adminHandler.showApplication(chatId, userId, applicationId, 'view', messageId);
          return;
        case 'confirm':
          await this.adminHandler.showApplication(chatId, userId, applicationId, 'verify', messageId);
          return;
        case 'reject':
          await this.adminHandler.showApplication(chatId, userId, applicationId, 'decline', messageId);
          return;
        case 'verify':
          await this.adminHandler.confirmPayment(applicationId, userId, messageId);
          return;
        case 'decline':
          await this.adminHandler.rejectApplication(applicationId, userId, messageId);
          return;
      }
    }

    switch (data) {
      case 'admin_panel':
        this.adminGuideHandler.resetDraft();
        await this.adminHandler.showAdminPanel(chatId, userId);
        break;
      case 'admin_applications':
        await this.adminHandler.showApplications(chatId, userId, 0, messageId);
        break;
      case 'admin_bookings':
        await this.adminHandler.showBookings(chatId, userId);
        break;
      case 'admin_stats':
        await this.adminHandler.showStats(chatId, userId);
        break;
      case 'admin_celebrate':
        // Send a celebratory clap to Anna
        await this.adminHandler.sendCelebration(userId);
        break;
      case 'admin_confirm_payment':
        // Legacy / batch confirm button — show applications list for selection
        await this.adminHandler.showApplications(chatId, userId, 0, messageId);
        break;

      case "admin_add_program":
        await this.adminAddProgramHandler.start(chatId);
        break;

      // case "add_type_group":
      //   await this.adminAddProgramHandler.setType(chatId, "group");
      //   break;

      // case "add_type_intensive":
      //   await this.adminAddProgramHandler.setType(chatId, "intensive");
      //   break;

      // case "add_type_open_group":
      //   await this.adminAddProgramHandler.setType(chatId, "open_group");
      //   break;

      // case "add_type_individual":
      //   await this.adminAddProgramHandler.setType(chatId, "individual");
      //   break;


      case "admin_my_schedule":
        await this.adminHandler.showMySchedule(chatId, userId);
        break;

      case "admin_activities":
        await this.adminHandler.showActivitiesMenu(chatId, userId);
        break;

      case "admin_list_programs":
        await this.adminHandler.listPrograms(chatId, userId);
        break;

      case "admin_delete_program":
        await this.adminHandler.deleteProgramMenu(chatId, userId);
        break;

      case "admin_guides":
        this.adminGuideHandler.resetDraft();
        await this.adminGuideHandler.showGuidesMenu(chatId, userId);
        break;

      // case "add_confirm":
      //   await this.adminAddProgramHandler.confirm(chatId);
      //   break;

      // case "add_cancel":
      //   await this.adminAddProgramHandler.cancel(chatId);
      //   break;


      // case "add_date_manual":
      //   await this.adminAddProgramHandler.askStartDateManual(chatId);
      //   break;


    }

    if (data.startsWith('admin_call_')) {
      const appId = parseInt(data.replace('admin_call_', ''));
      if (!isNaN(appId)) {
        await this.adminHandler.showApplicantContact(appId, userId);
      }
      return;
    }

    if (
      data.startsWith("add_") ||
      data.startsWith("day_") ||
      data.startsWith("time_") ||
      data.startsWith("schedule_")
    ) {
      await this.adminAddProgramHandler.handleCallback(chatId, data);
      return;
    }


    // await this.bot.answerCallbackQuery(query.id);
  }

  private async handleNavigation(chatId: number, data: string): Promise<void> {
    switch (data) {
      case 'nav_info':
        await this.showInfoBlocks(chatId);
        break;
      case 'nav_start':
        await this.bookingHandler.resetSession(chatId);
        await this.bot.sendMessage(chatId, 'Что хочешь сделать?', { reply_markup: generateMainKeyboard() });
        break;
      case 'nav_programs':
      case 'nav_prices':
      case 'nav_booking':
        await this.programsHandler.showPrograms(chatId);
        break;
      case 'nav_studio':
      case 'nav_contacts':
      case 'nav_equipment':
        await this.startHandler.handleNavigation(chatId, data.slice(4));
        break;
      case 'nav_guides':
        await this.startHandler.showGuidesList(chatId);
        break;
      default:
        await this.bot.sendMessage(chatId, 'Выбери действие в меню.', { reply_markup: generateMainKeyboard() });
    }
  }

  private async showInfoBlocks(chatId: number): Promise<void> {
    try {
      const infoMessage = `<b>Как подготовиться к занятию</b>\n\n`;

      const keyboard = {
        inline_keyboard: [
          [{ text: '📍 Студия', callback_data: 'nav_studio' }],
          [{ text: '📞 Контакты', callback_data: 'nav_contacts' }],
          [{ text: '👗 Что взять', callback_data: 'nav_equipment' }],
          [{ text: '📚 Гайды', callback_data: 'nav_guides' }],
          [{ text: '🏠 В начало', callback_data: 'nav_start' }]
        ]
      };

      await this.bot.sendMessage(chatId, infoMessage, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });

      Logger.success(`Информационные блоки показаны для чата ${chatId}`);
    } catch (error) {
      Logger.error(`Ошибка показа главного меню для чата ${chatId}:`, error);
      await this.bot.sendMessage(
        chatId,
        '❌ Произошла ошибка. Попробуйте команду /start'
      );
    }
  }

  private async showStudioInfo(chatId: number): Promise<void> {
    // TODO: Реализовать показ информации о студии
    await this.bot.sendMessage(chatId, '📍 Информация о студии...');
  }

  private async showEquipmentInfo(chatId: number): Promise<void> {
    // TODO: Реализовать показ информации о снаряжении
    await this.bot.sendMessage(chatId, '👗 Что взять с собой...');
  }
  private async showProgramsByType(chatId: number, type: string): Promise<void> {
    try {
      // Показываем программы определенного типа
      await this.programsHandler.showProgramsByType(chatId, type);
    } catch (error) {
      console.error(`Error showing programs by type ${type}:`, error);
      await this.bot.sendMessage(chatId, '❌ Не удалось загрузить программы');
    }
  }
}



// import type TelegramBot from 'node-telegram-bot-api';
// import { AdminHandler } from './adminHandler';
// import { BookingHandler } from './bookingHandler';
// import { ProgramsHandler } from './programsHandler';
// import { StartHandler } from './startHandler';
// import { Logger } from '../utils/logger';
// import { AdminAddProgramHandler } from './adminAddProgramHandler';
// import { MyBookingsHandler } from './myBookingsHandler';
// import { AdminGuideHandler } from './adminGuideHandler';
// import { config } from '../config';


// // Константы для callback данных
// const CALLBACK_PREFIXES = {
//   GUIDE: 'guide_',
//   ADMIN_GUIDE: 'admin_guide_',
//   GUIDE_CATEGORY: 'guide_category_',
//   GUIDE_LINKS_DONE: 'guide_links_done',
//   SHOW_PHONE: 'show_phone_number',
//   BROADCAST_ALL: 'broadcast_all',
//   BROADCAST_ACTIVE: 'broadcast_active',
//   BROADCAST_PROGRAM: 'broadcast_program_',
//   ADMIN_DELETE: 'admin_delete_',
//   IND: 'ind_',
//   IND_DAYS_DONE: 'ind_days_done',
//   BROADCAST_CONFIRM: 'broadcast_confirm',
//   BROADCAST_CANCEL: 'broadcast_cancel',
//   NOTES_SKIP: 'notes_skip',
//   ADMIN: 'admin_',
//   ADD_TYPE: 'add_type_',
//   ADD_CONFIRM: 'add_confirm',
//   DURATION: 'duration_',
//   SINGLE_DATE: 'single_date_',
//   TOGGLE_FULL: 'toggle_full_',
//   FULL_DONE: 'full_done',
//   OPTION_FULL: 'option_full_',
//   BOOK: 'book_',
//   OPTION: 'option_',
//   NAV_MY_BOOKINGS: 'nav_my_bookings',
//   NAV_SCHEDULE: 'nav_schedule',
//   NAV: 'nav_',
//   PROGRAM: 'program_',
//   BOOKING_CONFIRM: 'booking_confirm',
//   BOOKING_CANCEL: 'booking_cancel',
//   PAYMENT: 'payment_',
//   ADMIN_CONFIRM: 'admin_confirm_',
//   ADMIN_REJECT: 'admin_reject_',
//   ADMIN_CALL: 'admin_call_',
// } as const;

// // Типы для callback данных
// type CallbackData = string;

// export class CallbackHandler {
//   // Маппинг callback префиксов на обработчики
//   private readonly handlers: Map<string, (data: string, query: TelegramBot.CallbackQuery) => Promise<void>>;

//   constructor(
//     private bot: TelegramClient,
//     private adminHandler: AdminHandler,
//     private bookingHandler: BookingHandler,
//     private programsHandler: ProgramsHandler,
//     private startHandler: StartHandler,
//     private myBookingsHandler: MyBookingsHandler,
//     private adminAddProgramHandler: AdminAddProgramHandler,
//     private adminGuideHandler: AdminGuideHandler,
//   ) {
//     this.handlers = this.initializeHandlers();
//   }

//   private initializeHandlers(): Map<string, (data: string, query: TelegramBot.CallbackQuery) => Promise<void>> {
//     const handlers = new Map();

//     // Guide handlers
//     handlers.set(CALLBACK_PREFIXES.ADMIN_GUIDE, (data: any, query: TelegramBot.CallbackQuery) =>
//       this.adminGuideHandler.handleCallback(query));
//     handlers.set(CALLBACK_PREFIXES.GUIDE_CATEGORY, (data: any, query: TelegramBot.CallbackQuery) =>
//       this.adminGuideHandler.handleCallback(query));
//     handlers.set(CALLBACK_PREFIXES.GUIDE_LINKS_DONE, (data: any, query: TelegramBot.CallbackQuery) =>
//       this.adminGuideHandler.handleCallback(query));
//     handlers.set(CALLBACK_PREFIXES.GUIDE, (data: string, query: { message: { chat: { id: number; }; }; }) =>
//       this.handleUserGuide(data, query.message?.chat.id));

//     // Broadcast handlers
//     handlers.set(CALLBACK_PREFIXES.BROADCAST_ALL, (data: any, query: { message: { chat: { id: number; }; }; from: { id: number | undefined; }; }) =>
//       this.adminHandler.handleSegmentSelection(query.message?.chat.id, 'all', query.from.id));
//     handlers.set(CALLBACK_PREFIXES.BROADCAST_ACTIVE, (data: any, query: { message: { chat: { id: number; }; }; from: { id: number | undefined; }; }) =>
//       this.adminHandler.handleSegmentSelection(query.message?.chat.id, 'active', query.from.id));
//     handlers.set(CALLBACK_PREFIXES.BROADCAST_CONFIRM, (data: any, query: { message: { chat: { id: number; }; }; from: { id: number | undefined; }; }) =>
//       this.adminHandler.confirmBroadcast(query.message?.chat.id, query.from.id));
//     handlers.set(CALLBACK_PREFIXES.BROADCAST_CANCEL, (data: any, query: { message: { chat: { id: number; }; }; from: { id: number | undefined; }; }) =>
//       this.adminHandler.cancelBroadcast(query.message?.chat.id, query.from.id));

//     // Admin program handlers
//     handlers.set(CALLBACK_PREFIXES.IND, (data: string, query: { message: { chat: { id: number; }; }; }) =>
//       this.adminAddProgramHandler.handleCallback(query.message?.chat.id, data));
//     handlers.set(CALLBACK_PREFIXES.IND_DAYS_DONE, (data: string, query: { message: { chat: { id: number; }; }; }) =>
//       this.adminAddProgramHandler.handleCallback(query.message?.chat.id, data));
//     handlers.set(CALLBACK_PREFIXES.DURATION, (data: string, query: { message: { chat: { id: number; }; }; }) =>
//       this.adminAddProgramHandler.handleCallback(query.message?.chat.id, data));
//     handlers.set(CALLBACK_PREFIXES.ADD_TYPE, (data: string, query: { message: { chat: { id: number; }; }; }) =>
//       this.adminAddProgramHandler.handleCallback(query.message?.chat.id, data));

//     // Booking handlers
//     handlers.set(CALLBACK_PREFIXES.NOTES_SKIP, (data: any, query: { message: { chat: { id: number; }; }; }) =>
//       this.bookingHandler.handleNotes(query.message?.chat.id, 'нет'));
//     handlers.set(CALLBACK_PREFIXES.SINGLE_DATE, (data: string, query: { message: { chat: { id: number; }; }; }) =>
//       this.handleSingleDate(data, query.message?.chat.id));
//     handlers.set(CALLBACK_PREFIXES.TOGGLE_FULL, (data: string, query: { message: { chat: { id: number; }; }; }) =>
//       this.handleToggleFull(data, query.message?.chat.id));
//     handlers.set(CALLBACK_PREFIXES.FULL_DONE, (data: any, query: { message: { chat: { id: number; }; }; }) =>
//       this.bookingHandler.finishFullBooking(query.message?.chat.id));
//     handlers.set(CALLBACK_PREFIXES.OPTION_FULL, (data: string, query: TelegramBot.CallbackQuery) =>
//       this.handleOptionFull(data, query));
//     handlers.set(CALLBACK_PREFIXES.OPTION, (data: string, query: TelegramBot.CallbackQuery) =>
//       this.handleOption(data, query));
//     handlers.set(CALLBACK_PREFIXES.BOOK, (data: string, query: TelegramBot.CallbackQuery) =>
//       this.handleBook(data, query));
//     handlers.set(CALLBACK_PREFIXES.BOOKING_CONFIRM, (data: any, query: { message: { chat: { id: number; }; }; }) =>
//       this.bookingHandler.confirmBooking(query.message?.chat.id));
//     handlers.set(CALLBACK_PREFIXES.BOOKING_CANCEL, (data: any, query: { message: { chat: { id: number; }; }; }) =>
//       this.bookingHandler.cancelBooking(query.message?.chat.id));
//     handlers.set(CALLBACK_PREFIXES.PAYMENT, (data: string, query: { message: { chat: { id: number; }; }; }) =>
//       this.handlePayment(data, query.message?.chat.id));

//     // Navigation handlers
//     handlers.set(CALLBACK_PREFIXES.NAV_MY_BOOKINGS, (data: any, query: { message: { chat: { id: number; }; }; from: { id: number; }; }) =>
//       this.myBookingsHandler.showMyBookings(query.message?.chat.id, query.from.id));
//     handlers.set(CALLBACK_PREFIXES.NAV_SCHEDULE, (data: any, query: { message: { chat: { id: number; }; }; }) =>
//       this.startHandler.handleNavigation(query.message?.chat.id, 'schedule'));
//     handlers.set(CALLBACK_PREFIXES.NAV, (data: string, query: { message: { chat: { id: number; }; }; }) =>
//       this.handleNavigation(query.message?.chat.id, data));

//     // Program handlers
//     handlers.set(CALLBACK_PREFIXES.PROGRAM, (data: string, query: { message: { chat: { id: number; }; }; }) =>
//       this.handleProgram(data, query.message?.chat.id));

//     // Show phone
//     handlers.set(CALLBACK_PREFIXES.SHOW_PHONE, (data: any, query: { message: { chat: { id: number; }; }; }) =>
//       this.handleShowPhone(query.message?.chat.id));

//     return handlers;
//   }

//   async handle(query: TelegramBot.CallbackQuery): Promise<void> {
//     const startTime = Date.now();

//     try {
//       // Валидация
//       if (!this.validateCallback(query)) {
//         return;
//       }

//       const { chatId, data, user } = this.extractCallbackData(query);

//       Logger.info(`🔄 Callback: ${data} от ${user.id}`);

//       // Отвечаем на callback сразу, чтобы убрать "часики" в Telegram
//       await this.bot.answerCallbackQuery(query.id);

//       // Специальная обработка для admin_delete_ (регулярное выражение)
//       if (this.isAdminDeleteCallback(data)) {
//         await this.handleAdminDelete(data, chatId, user.id);
//         return;
//       }

//       // Специальная обработка для broadcast_program_
//       if (this.isBroadcastProgramCallback(data)) {
//         await this.handleBroadcastProgram(data, chatId, user.id);
//         return;
//       }

//       // Специальная обработка для admin_confirm_, admin_reject_, admin_call_
//       if (this.isAdminActionCallback(data)) {
//         await this.handleAdminAction(data, chatId, user.id, query);
//         return;
//       }

//       // Поиск обработчика по префиксу
//       for (const [prefix, handler] of this.handlers.entries()) {
//         if (data.startsWith(prefix)) {
//           await handler(data, query);
//           Logger.success(`✅ Callback обработан за ${Date.now() - startTime}ms: ${data}`);
//           return;
//         }
//       }

//       // Если это admin_* callback, но не нашелся в специальных обработчиках
//       if (data.startsWith(CALLBACK_PREFIXES.ADMIN)) {
//         await this.handleAdminGeneric(data, chatId, user.id, query);
//         return;
//       }

//       Logger.warn(`⚠️ Неизвестный callback: ${data}`);

//     } catch (error) {
//       this.handleError(error, query);
//     }
//   }

//   private validateCallback(query: TelegramBot.CallbackQuery): boolean {
//     if (!query.data || !query.message) {
//       Logger.warn('⚠️ Callback без данных или сообщения');
//       return false;
//     }
//     return true;
//   }

//   private extractCallbackData(query: TelegramBot.CallbackQuery) {
//     return {
//       chatId: query.message!.chat.id,
//       data: query.data!,
//       user: query.from
//     };
//   }

//   private isAdminDeleteCallback(data: string): boolean {
//     return /^admin_delete_\d+$/.test(data);
//   }

//   private isBroadcastProgramCallback(data: string): boolean {
//     return data.startsWith(CALLBACK_PREFIXES.BROADCAST_PROGRAM);
//   }

//   private isAdminActionCallback(data: string): boolean {
//     return data.startsWith(CALLBACK_PREFIXES.ADMIN_CONFIRM) ||
//       data.startsWith(CALLBACK_PREFIXES.ADMIN_REJECT) ||
//       data.startsWith(CALLBACK_PREFIXES.ADMIN_CALL);
//   }

//   private async handleUserGuide(data: string, chatId: number): Promise<void> {
//     const guideId = parseInt(data.replace(CALLBACK_PREFIXES.GUIDE, ''));
//     if (!isNaN(guideId)) {
//       await this.startHandler.showGuide(chatId, guideId);
//     }
//   }

//   private async handleSingleDate(data: string, chatId: number): Promise<void> {
//     const sessionId = Number(data.replace(CALLBACK_PREFIXES.SINGLE_DATE, ''));
//     await this.bookingHandler.selectSingleLessonDate(chatId, sessionId, message.message_id);
//   }

//   private async handleToggleFull(data: string, chatId: number): Promise<void> {
//     const sessionId = Number(data.replace(CALLBACK_PREFIXES.TOGGLE_FULL, ''));
//     await this.bookingHandler.toggleFullSession(chatId, sessionId, message.message_id);
//   }

//   private async handleOptionFull(data: string, query: TelegramBot.CallbackQuery): Promise<void> {
//     const programId = Number(data.split('_')[2]);
//     await this.bookingHandler.selectOpenGroupOption(
//       query.message!.chat.id,
//       'full',
//       programId,
//       query.from
//     );
//   }

//   private async handleOption(data: string, query: TelegramBot.CallbackQuery): Promise<void> {
//     const parts = data.split('_');
//     const option = parts[1] as 'single' | 'full';
//     const programId = Number(parts[2]);

//     await this.bookingHandler.selectOpenGroupOption(
//       query.message!.chat.id,
//       option,
//       programId,
//       query.from
//     );
//   }

//   private async handleBook(data: string, query: TelegramBot.CallbackQuery): Promise<void> {
//     const programId = parseInt(data.replace(CALLBACK_PREFIXES.BOOK, ''));
//     await this.bookingHandler.startBooking(query.message!.chat.id, programId, query.from);
//   }

//   private async handlePayment(data: string, chatId: number): Promise<void> {
//     const method = data.replace(CALLBACK_PREFIXES.PAYMENT, '');
//     await this.bookingHandler.handlePaymentMethod(chatId, method);
//   }

//   private async handleShowPhone(chatId: number): Promise<void> {
//     await this.bot.sendMessage(
//       chatId,
//       `📞 <b>Телефон Анны:</b>\n${config.anna.phone}`,
//       { parse_mode: 'HTML' }
//     );
//   }

//   private async handleAdminDelete(data: string, chatId: number, userId: number): Promise<void> {
//     const id = parseInt(data.replace(CALLBACK_PREFIXES.ADMIN_DELETE, ''));
//     await this.adminHandler.deleteProgramById(chatId, id, userId);
//   }

//   private async handleBroadcastProgram(data: string, chatId: number, userId: number): Promise<void> {
//     const programId = Number(data.replace(CALLBACK_PREFIXES.BROADCAST_PROGRAM, ''));
//     await this.adminHandler.startBroadcastForProgram(chatId, programId, userId);
//   }

//   private async handleAdminAction(data: string, chatId: number, userId: number, query: TelegramBot.CallbackQuery): Promise<void> {
//     if (data.startsWith(CALLBACK_PREFIXES.ADMIN_CONFIRM)) {
//       const appId = parseInt(data.replace(CALLBACK_PREFIXES.ADMIN_CONFIRM, ''));
//       if (!isNaN(appId)) {
//         await this.adminHandler.confirmPayment(appId, userId);
//       }
//     } else if (data.startsWith(CALLBACK_PREFIXES.ADMIN_REJECT)) {
//       const appId = parseInt(data.replace(CALLBACK_PREFIXES.ADMIN_REJECT, ''));
//       if (!isNaN(appId)) {
//         await this.adminHandler.rejectApplication(appId, userId);
//       }
//     } else if (data.startsWith(CALLBACK_PREFIXES.ADMIN_CALL)) {
//       const appId = parseInt(data.replace(CALLBACK_PREFIXES.ADMIN_CALL, ''));
//       if (!isNaN(appId)) {
//         await this.adminHandler.showApplicantContact(appId, userId);
//       }
//     }
//   }

//   private async handleAdminGeneric(data: string, chatId: number, userId: number, query: TelegramBot.CallbackQuery): Promise<void> {
//     // Проверяем, может это add_* или другие общие паттерны
//     if (data.startsWith('add_') ||
//       data.startsWith('day_') ||
//       data.startsWith('time_') ||
//       data.startsWith('schedule_') ||
//       data.startsWith('intensive_days_') ||
//       data.startsWith('int_time_')) {
//       await this.adminAddProgramHandler.handleCallback(chatId, data);
//       return;
//     }

//     // Обработка основных admin команд
//     switch (data) {
//       case 'admin_panel':
//         await this.adminHandler.showAdminPanel(chatId, userId);
//         break;
//       case 'admin_applications':
//         await this.adminHandler.showApplications(chatId, userId, 0, messageId);
//         break;
//       case 'admin_bookings':
//         await this.adminHandler.showBookings(chatId, userId);
//         break;
//       case 'admin_stats':
//         await this.adminHandler.showStats(chatId, userId);
//         break;
//       case 'admin_celebrate':
//         await this.adminHandler.sendCelebration(userId);
//         break;
//       case 'admin_confirm_payment':
//         await this.adminHandler.showApplications(chatId, userId, 0, messageId);
//         break;
//       case 'admin_add_program':
//         await this.adminAddProgramHandler.start(chatId);
//         break;
//       case 'admin_my_schedule':
//         await this.adminHandler.showMySchedule(chatId, userId);
//         break;
//       case 'admin_activities':
//         await this.adminHandler.showActivitiesMenu(chatId, userId);
//         break;
//       case 'admin_list_programs':
//         await this.adminHandler.listPrograms(chatId, userId);
//         break;
//       case 'admin_delete_program':
//         await this.adminHandler.deleteProgramMenu(chatId, userId);
//         break;
//       case 'admin_broadcast':
//         await this.adminHandler.startBroadcast(chatId, userId);
//         break;
//       case 'admin_guides':
//         await this.adminGuideHandler.showGuidesMenu(chatId, userId);
//         break;
//       case 'add_type_group':
//         await this.adminAddProgramHandler.setType(chatId, 'group');
//         break;
//       case 'add_type_intensive':
//         await this.adminAddProgramHandler.setType(chatId, 'intensive');
//         break;
//       case 'add_type_open_group':
//         await this.adminAddProgramHandler.setType(chatId, 'open_group');
//         break;
//       case 'add_type_individual':
//         await this.adminAddProgramHandler.setType(chatId, 'individual');
//         break;
//       case 'add_confirm':
//         await this.adminAddProgramHandler.confirm(chatId);
//         break;
//       default:
//         Logger.warn(`⚠️ Неизвестный admin callback: ${data}`);
//     }
//   }

//   private async handleProgram(data: string, chatId: number): Promise<void> {
//     const programTypeOrId = data.replace(CALLBACK_PREFIXES.PROGRAM, '');
//     const programId = parseInt(programTypeOrId);

//     if (!isNaN(programId)) {
//       await this.programsHandler.showProgramDetails(chatId, programId);
//     } else {
//       await this.programsHandler.showProgramsByType(chatId, programTypeOrId);
//     }
//   }

//   private async handleNavigation(chatId: number, data: string): Promise<void> {
//     const action = data.replace(CALLBACK_PREFIXES.NAV, '');

//     try {
//       switch (action) {
//         case 'info':
//           await this.showInfoBlocks(chatId);
//           break;
//         case 'start':
//           await this.showStartMenu(chatId);
//           break;
//         case 'prices':
//         case 'studio':
//         case 'contacts':
//         case 'equipment':
//           await this.startHandler.handleNavigation(chatId, action);
//           break;
//         case 'programs':
//           await this.programsHandler.showPrograms(chatId);
//           break;
//         case 'guides':
//           await this.startHandler.showGuidesList(chatId);
//           break;
//         case 'booking':
//           await this.bot.sendMessage(chatId, 'Для записи выберите программу из списка:');
//           await this.programsHandler.showPrograms(chatId);
//           break;
//         default:
//           Logger.warn(`⚠️ Неизвестная навигация: ${action}`);
//           await this.bot.sendMessage(chatId, 'Выберите действие:');
//       }
//     } catch (error) {
//       Logger.error(`Ошибка навигации ${action}:`, error);
//       await this.bot.sendMessage(chatId, '❌ Произошла ошибка при навигации');
//     }
//   }

//   private async showStartMenu(chatId: number): Promise<void> {
//     try {
//       const keyboard = {
//         inline_keyboard: [
//           [{ text: '💃 Записаться', callback_data: 'nav_programs' }],
//           [
//             { text: '📅 Мои занятия', callback_data: 'nav_my_bookings' },
//             { text: '🗓 Расписание студии', callback_data: 'nav_schedule' }
//           ],
//           [{ text: 'ℹ️ Информация', callback_data: 'nav_info' }],
//         ]
//       };

//       await this.bot.sendMessage(chatId, 'Выберите действие', {
//         parse_mode: 'HTML',
//         reply_markup: keyboard
//       });

//       Logger.success(`Главное меню показано для чата ${chatId}`);
//     } catch (error) {
//       Logger.error(`Ошибка показа главного меню для чата ${chatId}:`, error);
//       await this.bot.sendMessage(
//         chatId,
//         '❌ Произошла ошибка. Попробуйте команду /start'
//       );
//     }
//   }

//   private async showInfoBlocks(chatId: number): Promise<void> {
//     try {
//       const infoMessage = `ℹ️ <b>Информация</b>\n\nВыберите раздел:`;

//       const keyboard = {
//         inline_keyboard: [
//           [{ text: '📍 Студия', callback_data: 'nav_studio' }],
//           [{ text: '📞 Контакты', callback_data: 'nav_contacts' }],
//           [{ text: '👗 Что взять', callback_data: 'nav_equipment' }],
//           [{ text: '📚 Гайды', callback_data: 'nav_guides' }],
//           [{ text: '🏠 В начало', callback_data: 'nav_start' }]
//         ]
//       };

//       await this.bot.sendMessage(chatId, infoMessage, {
//         parse_mode: 'HTML',
//         reply_markup: keyboard
//       });

//       Logger.success(`Информационные блоки показаны для чата ${chatId}`);
//     } catch (error) {
//       Logger.error(`Ошибка показа информационных блоков для чата ${chatId}:`, error);
//     }
//   }

//   private handleError(error: unknown, query: TelegramBot.CallbackQuery): void {
//     Logger.error(`❌ Ошибка обработки callback ${query.data}:`, error);

//     this.bot.answerCallbackQuery(query.id, {
//       text: '❌ Произошла ошибка'
//     }).catch(e => Logger.error('Ошибка при отправке ответа на callback:', e));
//   }
// }