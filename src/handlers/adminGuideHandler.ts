import type TelegramBot from 'node-telegram-bot-api';
import type { TelegramClient } from '../bot/telegramClient';
import { GuideService } from '../database/services/GuideService';
import { AdminService } from '../database/services/AdminService';
import { buttonLabel } from '../utils/keyboards';
import { escapeHtml } from '../utils/formatters';
import { isPrivateChat, isTelegramId } from '../utils/telegramIdentity';

type Category = 'shoes' | 'equipment' | 'general';
const categories: Record<Category, string> = { shoes: 'Туфли', equipment: 'Одежда', general: 'Общее' };

interface Draft {
  id?: number;
  title?: string;
  category?: Category;
  content?: string;
  categoryMessageId?: number;
  previewMessageId?: number;
}

export class AdminGuideHandler {
  private draft: Draft | undefined;

  constructor(
    private bot: TelegramClient,
    private guideService: GuideService,
    private adminService: AdminService,
  ) {}

  async showGuidesMenu(chatId: number, userId?: number): Promise<void> {
    if (chatId !== userId || !this.adminService.isAdmin(chatId)) return;
    const guides = await this.guideService.getAllForAdmin();
    const rows: TelegramBot.InlineKeyboardButton[][] = guides.map(guide => guide.is_published ? [
      { text: `✏️ ${buttonLabel(guide.title, 28)}`, callback_data: `admin_guide_edit_${guide.id}` },
      { text: '🗑', callback_data: `admin_guide_delete_${guide.id}` },
    ] : [
      { text: `📚 Восстановить · ${buttonLabel(guide.title, 26)}`, callback_data: `admin_guide_publish_${guide.id}` },
    ]);
    rows.unshift([{ text: '➕ Создать новый гайд', callback_data: 'admin_guide_create' }]);
    rows.push([{ text: '🔙 Назад в админку', callback_data: 'admin_panel' }]);
    await this.bot.sendMessage(chatId, '📚 <b>Управление гайдами</b>\n\nВыбери гайд, чтобы изменить его текст.', {
      parse_mode: 'HTML', reply_markup: { inline_keyboard: rows },
    });
  }

  resetDraft(): void {
    this.draft = undefined;
  }

  async handleGuideInput(chatId: number, text: string): Promise<boolean> {
    const draft = this.draft;
    if (!draft || !this.adminService.isAdmin(chatId)) return false;
    const value = text.trim();
    if (!draft.title) {
      if (!value || value.length > 100) {
        await this.bot.sendMessage(chatId, 'Напиши название длиной до 100 символов.');
      } else {
        draft.title = value;
        const rows = (Object.keys(categories) as Category[]).map(category => [
          { text: categories[category], callback_data: `guide_category_${category}` },
        ]);
        rows.push([{ text: '❌ Отмена', callback_data: 'admin_guide_cancel' }]);
        const prompt = await this.bot.sendMessage(chatId, 'Выбери категорию гайда.', {
          reply_markup: { inline_keyboard: rows },
        });
        draft.categoryMessageId = prompt.message_id;
      }
      return true;
    }

    if (!draft.id && !draft.category) {
      await this.bot.sendMessage(chatId, 'Сначала выбери категорию кнопкой выше.');
    } else if (!value || value.length > 2500) {
      await this.bot.sendMessage(chatId, 'Текст гайда должен быть от 1 до 2500 символов.');
    } else {
      draft.content = escapeHtml(value);
      const preview = await this.bot.sendMessage(chatId, `<b>${escapeHtml(draft.title)}</b>\n\n${draft.content}`, {
        parse_mode: 'HTML', disable_web_page_preview: true,
        reply_markup: { inline_keyboard: [
          [{ text: draft.id ? '✅ Сохранить изменения' : '✅ Опубликовать', callback_data: 'admin_guide_save' }],
          [{ text: '❌ Отмена', callback_data: 'admin_guide_cancel' }],
        ] },
      });
      draft.previewMessageId = preview.message_id;
    }
    return true;
  }

  private async askForContent(chatId: number): Promise<void> {
    await this.bot.sendMessage(chatId, 'Пришли текст гайда. Можно добавить ссылки.', {
      reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'admin_guide_cancel' }]] },
    });
  }

  async handleCallback(query: TelegramBot.CallbackQuery): Promise<void> {
    const { message, from, data } = query;
    if (!data || !message || !isPrivateChat(message.chat, from) || !this.adminService.isAdmin(from.id)) return;
    const chatId = message.chat.id;
    if (data === 'admin_guide_create') {
      this.draft = {};
      await this.bot.sendMessage(chatId, 'Напиши название нового гайда.', {
        reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'admin_guide_cancel' }]] },
      });
    } else if (data === 'admin_guide_cancel') {
      this.resetDraft();
      await this.showGuidesMenu(chatId, from.id);
    } else if (data.startsWith('guide_category_')) {
      const category = data.slice('guide_category_'.length) as Category;
      if (!this.draft?.id && this.draft?.title && !this.draft.content && this.draft.categoryMessageId === message.message_id &&
        Object.prototype.hasOwnProperty.call(categories, category)) {
        this.draft.category = category;
        await this.askForContent(chatId);
      }
    } else if (data === 'admin_guide_save') {
      const draft = this.draft;
      if (!draft?.title || !draft.content || draft.previewMessageId !== message.message_id) {
        await this.bot.sendMessage(chatId, 'Черновик устарел. Открой нужный гайд заново.');
        return;
      }
      if (draft.id) {
        await this.guideService.update(draft.id, { content: draft.content, updated_at: new Date().toISOString() });
      } else if (draft.category) {
        await this.guideService.create({
          title: draft.title, content: draft.content, category: draft.category,
          links: [], is_published: true, sort_order: 0,
        });
      }
      this.resetDraft();
      await this.showGuidesMenu(chatId, from.id);
    } else {
      const action = /^admin_guide_(edit|delete|unpublish|publish)_(\d+)$/.exec(data);
      if (!action) return;
      const guideId = Number(action[2]);
      if (!isTelegramId(guideId)) return;
      const guide = await this.guideService.getById(guideId);
      if (action[1] === 'publish' && guide && !guide.is_published) {
        await this.guideService.update(guideId, { is_published: true, updated_at: new Date().toISOString() });
        this.resetDraft();
        await this.showGuidesMenu(chatId, from.id);
        return;
      }
      if (!guide?.is_published || action[1] === 'publish') {
        await this.showGuidesMenu(chatId, from.id);
        return;
      }
      if (action[1] === 'edit') {
        this.draft = { id: guideId, title: guide.title };
        await this.askForContent(chatId);
      } else if (action[1] === 'delete') {
        await this.bot.sendMessage(chatId, `Снять гайд «${guide.title}» с публикации?`, {
          reply_markup: { inline_keyboard: [
            [{ text: '🗑 Да, снять с публикации', callback_data: `admin_guide_unpublish_${guideId}` }],
            [{ text: '❌ Отмена', callback_data: 'admin_guides' }],
          ] },
        });
      } else {
        await this.guideService.update(guideId, { is_published: false, updated_at: new Date().toISOString() });
        this.resetDraft();
        await this.showGuidesMenu(chatId, from.id);
      }
    }
  }
}
