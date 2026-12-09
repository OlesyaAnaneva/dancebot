import type TelegramBot from 'node-telegram-bot-api';
import type { TelegramClient } from '../../bot/telegramClient';
import { formatApplication, escapeHtml } from '../../utils/formatters';
import { AdminService } from '../services/AdminService';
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

    const contact = userData.telegramUsername && /^[A-Za-z0-9_]{5,32}$/.test(userData.telegramUsername)
      ? userData.telegramUsername : undefined;
    const message = await formatApplication({
      ...application,
      user_name: userData.userName,
      user_phone: userData.phone || application.user_phone,
      programs: { title: userData.programTitle },
    }, '🎉 <b>НОВАЯ ЗАЯВКА!</b>') +
      `\n🆔 <b>ID заявки:</b> ${application.id}` +
      (contact ? `\n💬 <b>Telegram:</b> @${escapeHtml(contact)}` : '');
    const rows: TelegramBot.InlineKeyboardButton[][] = [
      [
        { text: '✅ Подтвердить', callback_data: `admin_confirm_${application.id}` },
        { text: '❌ Отклонить', callback_data: `admin_reject_${application.id}` },
      ],
    ];
    if (contact) rows.push([{ text: '💬 Написать', url: `https://t.me/${contact}` }]);
    rows.push([{ text: '📋 Заявки', callback_data: 'admin_applications' }]);
    await this.sendToAdmins(message, { reply_markup: { inline_keyboard: rows } });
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
