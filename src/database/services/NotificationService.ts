import type TelegramBot from 'node-telegram-bot-api';
import type { TelegramClient } from '../../bot/telegramClient';
import { formatCurrency, escapeHtml } from '../../utils/formatters';
import { AdminService } from '../services/AdminService';
import { isLatePayment } from '../../utils/bookingRules';
import { Application } from '../models/Application';

export class NotificationService {
  private adminService: AdminService;

  constructor(
    private bot: TelegramClient,
    adminService?: AdminService
  ) {
    this.adminService = adminService || new AdminService();
  }

  async sendNewApplication(
    application: Application,
    userData: {
      programTitle: string;
      userName: string;
      telegramUsername?: string;
      phone?: string;
    }
  ): Promise<void> {

    const message = '💳 <b>Перевод на проверке</b>\n\n' +
      `Заявка №${application.id} · <b>${formatCurrency(application.amount)}</b>\n` +
      `${escapeHtml(userData.userName)} · ${escapeHtml(userData.programTitle)}` +
      (isLatePayment(application) ? '\n\nУченица отметила перевод после окончания брони.' : '');

    await this.sendToAdmins(message, {
      reply_markup: { inline_keyboard: [
        [{ text: 'Открыть заявку', callback_data: `admin_application_${application.id}` }],
        [{ text: 'Все переводы', callback_data: 'admin_applications' }],
      ] },
    });
  }

  async sendToAdmins(message: string, options?: TelegramBot.SendMessageOptions): Promise<void> {
    const adminIds = await this.adminService.getAdminIds();
    for (const adminId of adminIds) {
      await this.bot.sendMessage(adminId, message, { parse_mode: 'HTML', ...options });
    }
  }

  async sendToUser(userId: number, message: string): Promise<void> {
    try {
      await this.bot.sendMessage(userId, message, { parse_mode: 'HTML' });
    } catch (error) {
      console.error(`Failed to send notification to user ${userId}:`, error);
    }
  }

}
