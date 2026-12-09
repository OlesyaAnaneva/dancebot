import type TelegramBot from 'node-telegram-bot-api';
import { TelegramClient } from './telegramClient';
import { isPrivateChat } from '../utils/telegramIdentity';
import { config } from '../config';

import { CallbackHandler } from '../handlers/callbackHandler';
import { StartHandler } from '../handlers/startHandler';
import { ProgramsHandler } from '../handlers/programsHandler';
import { AdminAddProgramHandler } from '../handlers/adminAddProgramHandler';
import { BookingHandler } from '../handlers/bookingHandler';
import { AdminHandler } from '../handlers/adminHandler';
import { MyBookingsHandler } from '../handlers/myBookingsHandler';

import { NotificationService } from '../database/services/NotificationService';

import { UserService } from '../database/services/UserService';
import { ProgramService } from '../database/services/ProgramService';
import { ApplicationService } from '../database/services/ApplicationService';
import { BookingService } from '../database/services/BookingService';
import { AdminService } from '../database/services/AdminService';
import { GuideService } from '../database/services/GuideService';
import { AdminGuideHandler } from '../handlers/adminGuideHandler';

export class DanceBot {
  private bot: TelegramClient;
  private adminService = new AdminService();
  private chatUpdates = new Map<number, Promise<void>>();
  private handlers: {
    start: StartHandler;
    programs: ProgramsHandler;
    booking: BookingHandler;
    admin: AdminHandler;
    callback: CallbackHandler;
  };
  private adminGuideHandler: AdminGuideHandler;
  private adminAddProgramHandler: AdminAddProgramHandler;

  constructor() {
    this.bot = new TelegramClient(config.token);

    // ✅ Сервисы
    const userService = new UserService();
    const programService = new ProgramService();
    const applicationService = new ApplicationService();
    const bookingService = new BookingService();
    const adminService = this.adminService;
    const guideService = new GuideService();

    const notificationService = new NotificationService(this.bot, adminService);

    // ✅ Хендлеры
    const startHandler = new StartHandler(this.bot, userService, programService, guideService);

    const adminHandler = new AdminHandler(
      this.bot,
      adminService,
      applicationService,
      bookingService,
      programService
    );

    const bookingHandler = new BookingHandler(
      this.bot,
      applicationService,
      programService,
      userService,
      notificationService,
      bookingService
    );

    const programsHandler = new ProgramsHandler(this.bot, programService);

    // ✅ Админ добавление занятий
    this.adminAddProgramHandler = new AdminAddProgramHandler(
      this.bot,
      programService
    );

    const myBookingsHandler = new MyBookingsHandler(
      this.bot,
      bookingService,
      applicationService,
      userService,
      programService
    );

    this.adminGuideHandler = new AdminGuideHandler(this.bot, guideService, adminService);

    const callbackHandler = new CallbackHandler(
      this.bot,
      adminHandler,
      bookingHandler,
      programsHandler,
      startHandler,
      myBookingsHandler,
      this.adminAddProgramHandler,
      this.adminGuideHandler,
      adminService,
    );

    this.handlers = {
      start: startHandler,
      programs: programsHandler,
      booking: bookingHandler,
      admin: adminHandler,
      callback: callbackHandler,
    };

  }

  async handleUpdate(update: TelegramBot.Update): Promise<void> {
    const chatId = (update.callback_query?.message ?? update.message)?.chat.id;
    if (chatId === undefined) return;

    const previous = this.chatUpdates.get(chatId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => this.dispatchUpdate(update));
    this.chatUpdates.set(chatId, current);
    try {
      await current;
    } finally {
      if (this.chatUpdates.get(chatId) === current) this.chatUpdates.delete(chatId);
    }
  }

  private async dispatchUpdate(update: TelegramBot.Update): Promise<void> {
    if (update.callback_query) {
      await this.handlers.callback.handle(update.callback_query);
      return;
    }
    const msg = update.message;
    if (!msg?.from || !isPrivateChat(msg.chat, msg.from)) return;

    const chatId = msg.chat.id;
    if (!msg.text?.startsWith('/') &&
      await this.handlers.admin.broadcast.handleText(chatId, msg.from.id, msg.text)) return;
    if (msg.contact) {
      await this.handlers.booking.handleContact(chatId, msg.contact, msg.from);
      return;
    }
    const text = msg.text?.trim();
    if (!text) return;
    if (/^\/start(?:@\w+)?(?:\s|$)/i.test(text)) {
      await this.handlers.booking.resetSession(chatId);
      await this.handlers.start.handleStart(msg);
      return;
    }
    if (/^\/programs(?:@\w+)?(?:\s|$)/i.test(text)) {
      await this.handlers.programs.showPrograms(chatId);
      return;
    }
    if (/^\/admin(?:@\w+)?(?:\s|$)/i.test(text)) {
      if (this.adminService.isAdmin(msg.from.id)) this.adminGuideHandler.resetDraft();
      await this.handlers.admin.showAdminPanel(chatId, msg.from.id);
      return;
    }
    if (text.startsWith('/')) return;

    if (this.adminService.isAdmin(msg.from.id)) {
      if (await this.adminGuideHandler.handleGuideInput(chatId, text)) return;
      if (await this.adminAddProgramHandler.handleText(chatId, text)) return;
    }
    await this.handlers.booking.handleMessage(chatId, text, msg.from);
  }

  start(): void {
    if (config.mode === 'polling') void this.bot.poll(update => this.handleUpdate(update));
  }
}

// Singleton export
let botInstance: DanceBot | null = null;

export const createBot = (): DanceBot => {
  if (!botInstance) {
    botInstance = new DanceBot();
    botInstance.start();
  }
  return botInstance;
};


export default createBot;
