import { escapeHtml } from '../utils/formatters';
import type TelegramBot from 'node-telegram-bot-api';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../config';
import type { AdminService } from '../database/services/AdminService';
import type { ProgramService } from '../database/services/ProgramService';
import { telegramSendFailure } from '../utils/telegramSendFailure';

interface Audience {
  segment: string;
  label: string;
}

interface Preview {
  messageId: number;
  text: string;
  recipients: number[];
}

interface Draft extends Audience {
  loading: boolean;
  preview?: Preview;
}

const menu = {
  inline_keyboard: [
    [{ text: '📢 Новая рассылка', callback_data: 'admin_broadcast' }],
    [{ text: '🏡 В админку', callback_data: 'admin_panel' }],
  ],
};

export class BroadcastHandler {
  private draft?: Draft;
  private running = false;

  constructor(
    private readonly bot: Pick<TelegramBot, 'sendMessage'>,
    private readonly adminService: Pick<AdminService, 'getUsersBySegment'>,
    private readonly programService: Pick<ProgramService, 'getAllActive' | 'getById'>,
    private readonly wait: (ms: number) => Promise<unknown> = delay,
  ) {}

  private canManage(chatId: number, userId: number): boolean {
    return Number.isSafeInteger(userId) && userId > 0 && chatId === userId &&
      userId === Number(config.annaTelegramId);
  }

  resetDraft(chatId: number, userId: number): void {
    if (this.canManage(chatId, userId)) this.draft = undefined;
  }

  async handleCallback(chatId: number, userId: number, data: string, messageId: number): Promise<void> {
    if (!this.canManage(chatId, userId)) return;
    if (this.running) {
      await this.bot.sendMessage(chatId, 'Рассылка уже идёт. Результат появится здесь.');
      return;
    }

    if (data === 'admin_broadcast') {
      this.draft = undefined;
      const programs = await this.programService.getAllActive().catch(() => null);
      const rows: TelegramBot.InlineKeyboardButton[][] = [
        ...(programs ?? []).map(program => [
          { text: `💃 ${program.title.slice(0, 45)}`, callback_data: `broadcast_program_${program.id}` },
        ]),
        [{ text: '📌 Всем активным ученикам', callback_data: 'broadcast_active' }],
        [{ text: '👥 Всем вообще', callback_data: 'broadcast_all' }],
        [{ text: '❌ Отмена', callback_data: 'broadcast_cancel' }],
      ];
      await this.bot.sendMessage(chatId, programs === null
        ? '📢 Кому отправить сообщение? Список занятий временно недоступен.'
        : '📢 Кому отправить сообщение?', { reply_markup: { inline_keyboard: rows } });
      return;
    }

    if (data === 'broadcast_cancel') {
      this.draft = undefined;
      await this.bot.sendMessage(chatId, '❌ Рассылка отменена.', { reply_markup: menu });
      return;
    }

    if (data === 'broadcast_confirm' || data === 'broadcast_self' || data === 'broadcast_rewrite') {
      const draft = this.draft;
      const preview = draft?.preview;
      if (!draft || !preview || preview.messageId !== messageId) {
        await this.bot.sendMessage(chatId, 'Этот предпросмотр устарел. Открой рассылку заново.', { reply_markup: menu });
        return;
      }
      if (data === 'broadcast_self') {
        await this.bot.sendMessage(chatId, preview.text, { parse_mode: 'HTML' });
      } else if (data === 'broadcast_rewrite') {
        this.draft = { segment: draft.segment, label: draft.label, loading: false };
        await this.askForText(chatId, this.draft.label);
      } else {
        this.draft = undefined;
        this.running = true;
        void this.sendAll(chatId, preview).catch(() => {
          console.error('Could not send broadcast result');
        }).finally(() => { this.running = false; });
      }
      return;
    }

    const segment = data.slice('broadcast_'.length);
    const programId = /^program_([1-9]\d*)$/.exec(segment)?.[1];
    if (segment !== 'all' && segment !== 'active' && (!programId || !Number.isSafeInteger(Number(programId)))) return;
    const draft: Draft = {
      segment, loading: false,
      label: segment === 'all' ? 'Все, кто запускал бота'
        : segment === 'active' ? 'С подтверждёнными записями' : `Участники занятия №${programId}`,
    };
    this.draft = draft;
    if (programId) {
      const program = await this.programService.getById(Number(programId)).catch(() => null);
      if (program) draft.label = `Участники «${program.title.slice(0, 100)}»`;
    }
    if (this.draft === draft) await this.askForText(chatId, draft.label);
  }

  private async askForText(chatId: number, label: string): Promise<void> {
    await this.bot.sendMessage(chatId, `✍️ Текст рассылки\n────────────────\nКому: ${label}\n\n👇 Пиши ниже:`, {
      reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'broadcast_cancel' }]] },
    });
  }

  async handleText(chatId: number, userId: number, input?: string): Promise<boolean> {
    const draft = this.draft;
    if (!this.canManage(chatId, userId) || !draft || draft.preview) return false;
    if (draft.loading) return true;
    const body = input?.trim();
    if (!body || body.length > 3500) {
      await this.bot.sendMessage(chatId, 'Для рассылки пришли текст до 3500 символов. Можно добавить ссылку.');
      return true;
    }
    draft.loading = true;
    try {
      const recipients = await this.adminService.getUsersBySegment(draft.segment);
      if (this.draft !== draft) return true;
      if (!recipients.length) {
        this.draft = undefined;
        await this.bot.sendMessage(chatId, 'В выбранной группе пока нет получателей.', { reply_markup: menu });
        return true;
      }
      const text = `💌 <b>Сообщение от Ани!</b>\n\n${escapeHtml(body)}\n\n` +
        'Если есть вопросы, пиши в личку 🤗\n\n' +
        'P.S. Это рассылка через нашего ботика, чтобы я могла оперативно делиться важным с вами 💫';
      const preview = await this.bot.sendMessage(chatId,
        `👀 <b>Предпросмотр рассылки:</b>\n\n${text}\n\n` +
        `📊 <b>Получатели:</b> ${escapeHtml(draft.label)} (${recipients.length} чел.)\n\nОтправляем сообщение?`, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [
            [
              { text: `✅ Да, отправить (${recipients.length})`, callback_data: 'broadcast_confirm' },
              { text: '❌ Отмена', callback_data: 'broadcast_cancel' },
            ],
            [{ text: '🧪 Тест себе', callback_data: 'broadcast_self' }, { text: '✏️ Изменить текст', callback_data: 'broadcast_rewrite' }],
          ] },
        });
      draft.preview = { messageId: preview.message_id, recipients, text };
    } catch {
      console.error('Could not prepare broadcast');
      await this.bot.sendMessage(chatId, 'Не удалось подготовить рассылку. Пришли текст ещё раз или нажми «Отмена».');
    } finally {
      draft.loading = false;
    }
    return true;
  }

  private async sendAll(chatId: number, preview: Preview): Promise<void> {
    await this.bot.sendMessage(chatId, `🚀 Начинаю рассылку для ${preview.recipients.length} пользователей...`).catch(() => undefined);
    let accepted = 0;
    let blocked = 0;
    let failed = 0;
    let skipped = 0;
    for (const [index, recipient] of preview.recipients.entries()) {
      let failure: ReturnType<typeof telegramSendFailure> | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await this.bot.sendMessage(recipient, preview.text, { parse_mode: 'HTML' });
          accepted++;
          failure = undefined;
          break;
        } catch (error) {
          failure = telegramSendFailure(error);
          if (failure.status !== 429 || !failure.retryAfter || failure.retryAfter > 10 || attempt > 0) break;
          await this.wait(failure.retryAfter * 1000);
        }
      }
      if (failure?.status === 429 || failure?.status === 401) {
        skipped = preview.recipients.length - index;
        break;
      }
      if (failure?.status === 403) blocked++;
      else if (failure) failed++;
      if (index < preview.recipients.length - 1) await this.wait(50);
    }
    const title = accepted ? '✅ Рассылка завершена!' : 'Telegram не принял ни одного сообщения';
    const lines = [
      title,
      `Принято Telegram: ${accepted} из ${preview.recipients.length}.`,
      blocked ? `Чат недоступен для бота: ${blocked}.` : '',
      failed ? `Другие ошибки отправки: ${failed}.` : '',
      skipped ? `Отправка остановлена Telegram. Осталось без отправки: ${skipped}.` : '',
    ].filter(Boolean);
    await this.bot.sendMessage(chatId, lines.join('\n'), { reply_markup: menu });
  }
}
