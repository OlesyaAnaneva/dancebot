import type TelegramBot from 'node-telegram-bot-api';
import type { TelegramClient } from '../bot/telegramClient';
import { AdminService } from '../database/services/AdminService';
import { ApplicationService } from '../database/services/ApplicationService';
import { BookingService } from '../database/services/BookingService';
import { ProgramService } from '../database/services/ProgramService';
import { escapeHtml, formatApplication, formatBooking, formatCurrency, formatDate } from '../utils/formatters';
import { config } from '../config';
import { buttonLabel, generateAdminKeyboard, pageButtons } from '../utils/keyboards';
import { supabase } from "../database/supabase";

import { bookingErrorMessage, isLatePayment, paymentState, studioDate } from '../utils/bookingRules';
import { isTelegramId } from '../utils/telegramIdentity';

import { BroadcastHandler } from './broadcastHandler';

export class AdminHandler {

  readonly broadcast: BroadcastHandler;

  constructor(
    private bot: TelegramClient,
    private adminService: AdminService,
    private applicationService: ApplicationService,
    private bookingService: BookingService,
    private programService: ProgramService
  ) {
    this.broadcast = new BroadcastHandler(bot, adminService, programService);
  }

  private async checkAccess(chatId: number, userId?: number): Promise<boolean> {
    if (!userId || chatId !== userId) {
      await this.bot.sendMessage(chatId, '❌ Пользователь не найден');
      return false;
    }

    const isAdmin = await this.adminService.isAdmin(userId);
    if (!isAdmin) {
      await this.bot.sendMessage(chatId, '⛔ Нет доступа к админ-панели');
      return false;
    }

    return true;
  }

  async showAdminPanel(chatId: number, userId?: number): Promise<void> {
    if (!await this.checkAccess(chatId, userId)) return;
    if (userId) this.broadcast.resetDraft(chatId, userId);
    const queue = await this.applicationService.getPending(0, 1).catch(() => undefined);
    await this.bot.sendMessage(chatId, '👑 <b>Управление занятиями</b>', {
      parse_mode: 'HTML', reply_markup: generateAdminKeyboard(queue?.count),
    });
  }

  async showApplications(chatId: number, userId: number, page = 0, messageId?: number): Promise<void> {
    if (!await this.checkAccess(chatId, userId)) return;
    const size = 6;
    const { applications, count } = await this.applicationService.getPending(page, size);
    if (page > 0 && !applications.length) {
      await this.showApplications(chatId, userId, 0, messageId);
      return;
    }
    const lines = applications.map(app =>
      `<b>№${app.id} · ${escapeHtml(buttonLabel(app.user_name || 'Ученица', 50))}</b> · ${formatCurrency(app.amount)}\n` +
      `${escapeHtml(buttonLabel(app.programs?.title || 'Занятие', 80))}${isLatePayment(app) ? ' · после срока брони' : ''}`
    );
    const rows: TelegramBot.InlineKeyboardButton[][] = applications.map(app => [{
      text: buttonLabel(`№${app.id} · ${app.user_name || 'Ученица'}`), callback_data: `admin_application_${app.id}`,
    }]);
    const navigation = pageButtons(page, (page + 1) * size < count, 'admin_queue_');
    if (navigation.length) rows.push(navigation);
    rows.push([
      { text: 'Обновить', callback_data: `admin_queue_${page}` },
      { text: '← Админка', callback_data: 'admin_panel' },
    ]);
    await this.showApplicationScreen(chatId,
      `💳 <b>Переводы на проверке · ${count}</b>\n\n${lines.join('\n\n') || 'Все переводы обработаны.'}`,
      rows, messageId);
  }

  async showApplication(
    chatId: number, userId: number, id: number, mode: 'view' | 'verify' | 'decline', messageId?: number,
  ): Promise<void> {
    if (!await this.checkAccess(chatId, userId) || !isTelegramId(id)) return;
    const app = await this.applicationService.getById(id);
    const rows: TelegramBot.InlineKeyboardButton[][] = [];
    if (!app) {
      await this.showApplicationScreen(chatId, 'Заявка не найдена.', [
        [{ text: '← К переводам', callback_data: 'admin_applications' }],
      ], messageId);
      return;
    }
    let text = await formatApplication(app);
    if (paymentState(app) === 'review') {
      if (mode === 'verify') {
        text += `\n\nСверь в выписке сумму <b>${formatCurrency(app.amount)}</b>. Подтверждение закрепит место и уведомит ученицу.`;
        rows.push([{ text: 'Да, перевод найден', callback_data: `admin_verify_${app.id}` }]);
      } else if (mode === 'decline') {
        text += '\n\nЗакрыть заявку? Место освободится, ученица получит уведомление.';
        rows.push([{ text: 'Да, закрыть заявку', callback_data: `admin_decline_${app.id}` }]);
      } else {
        rows.push([{ text: 'Сверить перевод', callback_data: `admin_confirm_${app.id}` }]);
        rows.push([{ text: 'Закрыть заявку', callback_data: `admin_reject_${app.id}` }]);
      }
    }
    if (app.users?.username && /^[A-Za-z0-9_]{5,32}$/.test(app.users.username)) {
      rows.push([{ text: 'Написать ученице', url: `https://t.me/${app.users.username}` }]);
    }
    rows.push(mode === 'view'
      ? [{ text: '← К переводам', callback_data: 'admin_applications' }]
      : [{ text: '← К заявке', callback_data: `admin_application_${app.id}` }]);
    await this.showApplicationScreen(chatId, text, rows, messageId);
  }

  private async showApplicationScreen(
    chatId: number, text: string, rows: TelegramBot.InlineKeyboardButton[][], messageId?: number,
  ): Promise<void> {
    const options = { parse_mode: 'HTML' as const, reply_markup: { inline_keyboard: rows } };
    if (messageId) {
      try {
        await this.bot.editMessageText(text, { ...options, chat_id: chatId, message_id: messageId });
        return;
      } catch {
        // An old Telegram message can be replaced by a fresh screen.
      }
    }
    await this.bot.sendMessage(chatId, text, options);
  }

  async showBookings(chatId: number, userId?: number): Promise<void> {
    if (!await this.checkAccess(chatId, userId)) return;

    try {
      const bookings = await this.bookingService.getAll();
      const activeBookings = bookings.filter(b => b.programs?.status === 'active');

      if (!activeBookings.length) {
        await this.bot.sendMessage(chatId, "📭 Нет подтвержденных записей");
        return;
      }

      // ================================
      // Группируем по типу программы
      // ================================
      const groupedByType: Record<string, any[]> = {};

      bookings.forEach((booking) => {
        const type = booking.programs?.type;

        if (!type) return;

        if (!groupedByType[type]) {
          groupedByType[type] = [];
        }

        groupedByType[type].push(booking);
      });

      // ================================
      // Подписи типов
      // ================================
      const typeLabels: Record<string, string> = {
        group: "👥 ГРУППОВЫЕ ЗАНЯТИЯ",
        individual: "👤 ИНДИВИДУАЛЬНЫЕ ЗАНЯТИЯ",
        open_group: "🚪 ОТКРЫТЫЕ ГРУППЫ",
        intensive: "🔥 ИНТЕНСИВЫ",
      };

      const typeOrder = ["group", "individual", "open_group", "intensive"];

      let message = `📅 <b>Подтвержденные записи (${bookings.length})</b>\n\n`;

      // ================================
      // Выводим по типам
      // ================================
      for (const type of typeOrder) {
        if (!groupedByType[type]) continue;

        const typeBookings = groupedByType[type];
        message += `──────────────\n\n`;
        message += `<b>${typeLabels[type]}</b>\n\n`;

        // ================================
        // Группируем внутри типа по программе
        // ================================
        const groupedByProgram: Record<string, any[]> = {};

        typeBookings.forEach((booking) => {
          const title = booking.programs?.title || "Без названия";

          if (!groupedByProgram[title]) {
            groupedByProgram[title] = [];
          }

          groupedByProgram[title].push(booking);
        });

        // ================================
        // Выводим каждую программу
        // ================================
        for (const [programTitle, programBookings] of Object.entries(groupedByProgram)) {

          message += `💃 <b>${escapeHtml(programTitle)}</b>\n`;

          for (let i = 0; i < programBookings.length; i++) {
            const booking = programBookings[i];
            const program = booking.programs;

            const user = booking.users;

            const fullName =
              user
                ? `${user.first_name || ""} ${user.last_name || ""}`.trim()
                : booking.user_name;

            let contactInfo = "";
            if (user?.username) {
              contactInfo = `💬 @${user.username}`;
            } else if (user?.phone) {
              const phone = user.phone.replace(/^\+/, '');
              contactInfo = `📞 ${phone}`;
            } else {
              contactInfo = "❓ нет контакта";
            }

            const price = formatCurrency(booking.amount || 0);

            let dateText = ['group', 'intensive'].includes(program?.type)
              ? `По расписанию: ${program?.schedule || 'уточняется'}`
              : "Абонемент / полный курс";

            // ============================================
            // 🎫 Разовая открытая группа → дата занятия
            // ============================================
            if (
              program?.type === "open_group" &&
              program?.single_price &&
              Number(booking.amount) === Number(program.single_price)
            ) {
              if (booking.session_id) {
                const { data: session } = await supabase
                  .from("program_sessions")
                  .select("session_date")
                  .eq("id", booking.session_id)
                  .single();

                dateText = session
                  ? formatDate(session.session_date)
                  : "Дата занятия не найдена";
              } else {
                dateText = "⚠️ session_id не сохранён";
              }
            }
            const payStatus =
              booking.payment_status === "paid"
              ? "✅ оплачено"
              : "⏳ не оплачено";

            message += `${i + 1}. <b>${fullName}</b> (${contactInfo}) [#${booking.id}]\n`;
            message += `   💰 ${price}\n`;
            message += `   ${payStatus}\n`;
            message += `   📅 ${dateText}\n\n`;
          }

          message += `──────────────\n\n`;
        }
      }

      // ================================
      // Отправляем сообщение
      // ================================
      await this.bot.sendMessage(chatId, message, {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              { text: "📊 Статистика", callback_data: "admin_stats" },
              { text: "🏡 В админку", callback_data: "admin_panel" },
            ],
          ],
        },
      });

    } catch (error) {
      console.error("Error showing bookings:", error);
      await this.bot.sendMessage(chatId, "❌ Ошибка загрузки записей");
    }
  }



  
  async showStats(chatId: number, userId?: number): Promise<void> {
    if (!await this.checkAccess(chatId, userId)) return;

    try {
      const appStats = await this.applicationService.getStats();
      const bookingStats = await this.bookingService.getStats();
      let message = `📊 <b>Статистика</b>\n\n` +
        `<b>Заявки:</b>\n` +
        `• Всего: ${appStats.total}\n` +
        `• Переводы на проверке: ${appStats.pending}\n` +
        `• Одобрены: ${appStats.approved}\n` +
        `• Оплачены: ${appStats.paid}\n` +
        (appStats.rejected ? `• Отклонены: ${appStats.rejected}\n` : '') +
        `• Подтверждённая сумма: ${formatCurrency(appStats.totalAmount)}\n\n` +
        `<b>Записи:</b>\n` +
        `• Всего: ${bookingStats.total}\n` +
        `• Сумма: ${formatCurrency(bookingStats.totalAmount)}\n\n`;

      // Include breakdown by program type if present
      const byType = bookingStats.byType || {} as any;
      const lines: string[] = [];
      if (byType.group && byType.group > 0) lines.push(`• групповые занятия: ${formatCurrency(byType.group)}`);
      if (byType.individual && byType.individual > 0) lines.push(`• индивидуальные занятия: ${formatCurrency(byType.individual)}`);
      if (byType.open_single && byType.open_single > 0) lines.push(`• открытая группа (разово): ${formatCurrency(byType.open_single)}`);
      if (byType.open_full && byType.open_full > 0) lines.push(`• открытая группа (полный цикл): ${formatCurrency(byType.open_full)}`);
      if (byType.intensive && byType.intensive > 0) lines.push(`• интенсивы: ${formatCurrency(byType.intensive)}`);

      if (lines.length > 0) {
        message += `<b>Из них:</b>\n` + lines.join('\n');
      }

      await this.bot.sendMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[
            { text: "🏡 В админку", callback_data: "admin_panel" },
            { text: '🎉', callback_data: 'admin_celebrate' }
          ]]
        }
      });
    } catch (error) {
      console.error('Error showing stats:', error);
      await this.bot.sendMessage(chatId, '❌ Ошибка загрузки статистики');
    }
  }

  // Отправляет смайлик аплодисментов в чат Ани и уведомляет админа
  async sendCelebration(requesterId?: number): Promise<void> {
    try {
      const annaId = Number(config.annaTelegramId);

      if (isNaN(annaId)) {
        if (requesterId)
          await this.bot.sendMessage(requesterId, '⚠️ ID Ани не настроен');
        return;
      }

      // 👏 Отправляем аплодисменты Ане
      await this.bot.sendMessage(annaId, '👏');

      // 🎲 Список мотивационных фраз
      const phrases = [
        "Ну всё, пошла жара 🔥",
        "Это успех, я считаю 😎",
        "Деньги есть — можно жить 💸",
        "Опа, бизнес пошёл 📈",
        "Шикарно, просто шикарно 💅",
        "Ну это уже уровень 🤝",
        "Жопы крутятся, лавэта мутится 💵",
        "Я в моменте 😌",
        "Сильнейшая 💃",
        "Легенда на месте 👑",
        "Пошёл движ, пошёл процесс 🔥",
        "Ну всё, теперь официально богиня бизнеса 😎",
        "Уважаем, ценим, любим ❤️",
        "Суету навела конкретную 💃",
        "Нормально так, нормально 😏",
        "ЭТО ПРЯМ ЖЁСТКО 💥",
        "Мощно. Очень мощно 🤝",
        "Сейчас бы так всегда 💸",
        "Ничего себе, вот это да 😳",
        "Аня, остановись… хотя нет, не останавливайся 😄",
        "Вот это поворот событий 🎬",
        "Это база ✅",
        "Всё чётко, всё по красоте 😎",
        "Ну всё, пошли миллионы 😂",
        "Главное — без паники, мы богаты 💵",
        "Деньги есть — можно и потанцевать 😂",
        "Ща как поднимемся 📈",
        "Ну всё, пошли миллионы 😂",
        "i am siiiiiiinging a song 🎤",
        "как дела это новый кадиллак 🚘",
        "Пу-пу-пу 🙈",
      ];


      // 🎲 Случайная фраза
      const randomPhrase =
        phrases[Math.floor(Math.random() * phrases.length)];

      // 💬 Отправляем админу поддержку
      if (requesterId) {
        await this.bot.sendMessage(requesterId, randomPhrase, {
          reply_markup: {
            inline_keyboard: [
              [{ text: '🏡 В админку', callback_data: 'admin_panel' }]
            ]
          }
        });
      }
    } catch (error) {
      console.error('Error sending celebration to Anna:', error);

      if (requesterId)
        await this.bot.sendMessage(requesterId, '❌ Не удалось отправить сообщение Ане');
    }
  }

  async rejectApplication(applicationId: number, adminId: number, messageId?: number): Promise<void> {
    if (!await this.checkAccess(adminId, adminId)) return;
    try {
      // Получаем данные заявки до обновления (чтобы знать, кому отправлять)
      const application = await this.applicationService.getById(applicationId);

      if (!application) {
        console.error(`❌ Заявка ${applicationId} не найдена при отклонении`);
        return;
      }

      // Обновляем статус заявки
      if (!await this.applicationService.reject(applicationId)) {
        await this.bot.sendMessage(adminId, 'Заявка уже обработана.');
        return;
      }
      await this.showApplicationScreen(adminId, `Заявка №${applicationId} закрыта.`, [
        [{ text: '← К переводам', callback_data: 'admin_applications' }],
      ], messageId);

      // Отправляем уведомление пользователю, если есть telegram_id
      if (isTelegramId(application.users?.telegram_id)) {
        const programTitle = application.programs?.title || 'Занятие';

        let message = `😔 <b>Заявка отклонена</b>\n\n` +
          `💃 <b>${escapeHtml(programTitle)}</b>\n` +
          `❌ К сожалению, ваша заявка была отклонена.\n\n`;

        message += `💛 Если у вас есть вопросы, вы можете связаться с Аней напрямую.`;

        await this.bot.sendMessage(application.users.telegram_id, message, {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '💬 Написать Ане', url: 'https://t.me/anv_karelina' }],
              [{ text: '💃 Другие занятия', callback_data: 'nav_programs' }]
            ]
          }
        });

        console.log(`✅ Уведомление об отклонении отправлено пользователю ${application.users.telegram_id}`);
      }

    } catch (error) {
      console.error('Error rejecting application:', error);
    }
  }

  // Показывает контактные данные заявителя администратору
  async showApplicantContact(applicationId: number, adminId: number): Promise<void> {
    if (!await this.checkAccess(adminId, adminId)) return;
    try {
      const app = await this.applicationService.getById(applicationId);
      if (!app) {
        if (adminId) await this.bot.sendMessage(adminId, '❌ Заявка не найдена');
        return;
      }

      const phone = app.user_phone || 'не указан';
      const username = app.users && (app.users as any).telegram_username ? `@${(app.users as any).telegram_username}` : (app.users && (app.users as any).username) || 'не указан';

      const text = `📞 Контакт заявителя:\n` +
        `• Телефон: ${phone}\n` +
        `• Telegram: ${username}`;

      if (adminId) {
        await this.bot.sendMessage(adminId, text);
      }
    } catch (error) {
      console.error('Error showing applicant contact:', error);
      if (adminId) await this.bot.sendMessage(adminId, '❌ Не удалось получить контактные данные');
    }
  }



  async confirmPayment(applicationId: number, adminId: number, messageId?: number): Promise<void> {
    if (!await this.checkAccess(adminId, adminId) || !isTelegramId(applicationId)) return;
    let booking;
    try {
      booking = await this.bookingService.confirmPayment(applicationId);
    } catch (error) {
      const message = bookingErrorMessage(error);
      if (!message) console.error('Payment confirmation transaction failed');
      await this.bot.sendMessage(adminId, `❌ ${message || 'Не удалось подтвердить оплату. Попробуйте ещё раз.'}`);
      return;
    }
    if (!booking) {
      await this.bot.sendMessage(adminId, `Оплата по заявке #${applicationId} уже подтверждена.`);
      return;
    }

    let notified = false;
    try {
      const application = await this.applicationService.getById(applicationId);
      if (application && isTelegramId(application.users?.telegram_id)) {
        const sessions = await this.programService.getSessions(booking.program_id);
        const selected = booking.session_id ? [booking.session_id] : application.session_ids;
        const next = selected?.length
          ? sessions.find(session => selected.includes(session.id))
          : sessions.find(session => session.session_date >= studioDate());
        const schedule = next
          ? `${formatDate(next.session_date)} — ${next.session_time}`
          : application.programs?.schedule || 'Ближайшее занятие уточняется';
        const groupLink = application.programs?.group_link;
        await this.bot.sendMessage(application.users.telegram_id,
          `🎉 <b>Запись подтверждена!</b>\n\n💃 <b>${escapeHtml(application.programs?.title || 'Занятие')}</b>\n` +
          `✅ Оплата получена, место закреплено за вами.\n\n📅 ${escapeHtml(schedule)}\n` +
          `📍 ${escapeHtml(config.studio.address)}\n\nВозьмите удобную одежду, танцевальные туфли и воду.`, {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [
              [{ text: '📅 Мои занятия', callback_data: 'nav_my_bookings' }],
              ...(groupLink && /^https:\/\/t\.me\//i.test(groupLink) ? [[{ text: '🔗 Чат группы', url: groupLink }]] : []),
              [{ text: '💬 Написать Ане', url: 'https://t.me/anv_karelina' }],
            ] },
          }
        );
        notified = true;
      }
    } catch {
      console.error('Payment confirmed, student notification failed');
    }
    await this.showApplicationScreen(adminId, `✅ Оплата по заявке №${applicationId} подтверждена.` +
      (notified ? '' : '\nУведомление ученице не доставлено. Напиши ей вручную.'), [
        [{ text: '← К переводам', callback_data: 'admin_applications' }],
      ], messageId);
  }

  async showActivitiesMenu(chatId: number, userId?: number) {
    if (!await this.checkAccess(chatId, userId)) return;

    await this.bot.sendMessage(
      chatId,
      "💃 <b>Активности</b>\n\nЧто хочешь сделать?",
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "➕ Создать активность", callback_data: "admin_add_program" }],
            [{ text: "📋 Список активностей", callback_data: "admin_list_programs" }],
            [{ text: "Скрыть занятие", callback_data: "admin_delete_program" }],
            [{ text: "🔙 Назад", callback_data: "admin_panel" }]
          ]
        }
      }
    );
  }




  async showMySchedule(chatId: number, userId?: number) {
    if (!await this.checkAccess(chatId, userId)) return;
    await this.programService.completePastIntensives();

    try {
      // Получаем только активные программы
      const programs = await this.programService.getAllActive();

      // Фильтруем только активные программы (status = 'active')
      const activePrograms = programs.filter(p => p.status === 'active');

      if (!activePrograms.length) {
        await this.bot.sendMessage(
          chatId,
          "<b>📭 Сейчас нет активных занятий.</b>\n\nНо можно создать!",
          {
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [{ text: "➕ Создать активность", callback_data: "admin_add_program" }],
                [{ text: "📋 Список активностей", callback_data: "admin_list_programs" }],
                [{ text: "Скрыть занятие", callback_data: "admin_delete_program" }],
                [{ text: "🏡 В админку", callback_data: "admin_panel" }]
              ]
            }
          }
        );
        return;
      }

      // Группируем программы по типу
      const groupedPrograms: Record<string, any[]> = {
        group: [],
        intensive: [],
        open_group: [],
        individual: []
      };

      activePrograms.forEach(p => {
        if (groupedPrograms[p.type]) {
          groupedPrograms[p.type].push(p);
        }
      });

      // Формируем сообщение
      let msg = `📅 <b>Моё расписание</b>\n\n`;

      // ====================
      // 🔥 ИНТЕНСИВЫ
      // ====================
      // if (groupedPrograms.intensive.length > 0) {
      //   msg += `🔥 <b>ИНТЕНСИВЫ</b>\n\n`;

      //   groupedPrograms.intensive.forEach((p, i) => {
      //     // Форматируем дату начала
      //     const startDate = new Date(p.start_date);
      //     const endDate = p.end_date ? new Date(p.end_date) : null;

      //     let dateRange = formatDate(startDate);
      //     if (endDate) {
      //       dateRange += ` — ${formatDate(endDate)}`;
      //     }

      //     msg += `${i + 1}. <b>${p.title}</b>\n`;
      //     msg += `   📅 <i>${dateRange}</i>\n`;

      //     // Парсим расписание интенсива
      //     if (p.schedule && p.schedule.includes('Расписание интенсива:')) {
      //       // Извлекаем только строки с датами и временем
      //       const scheduleLines = p.schedule.split('\n').filter(line =>
      //         line.includes('—') && line.includes('<b>')
      //       );

      //       scheduleLines.forEach(line => {
      //         // Убираем HTML теги
      //         const cleanLine = line.replace(/<[^>]*>/g, '');
      //         msg += `   ⏰ ${cleanLine}\n`;
      //       });
      //     } else {
      //       msg += `   ⏰ ${p.schedule || 'Расписание не указано'}\n`;
      //     }

      //     msg += `   👥 ${p.current_participants}/${p.max_participants}\n`;
      //     msg += `   💰 ${p.price} ₽\n\n`;
      //   });

      //   msg += `\n`;
      // }

      // ====================
      // 🔥 ИНТЕНСИВЫ
      // ====================
      if (groupedPrograms.intensive.length > 0) {
        msg += `🔥 <b>ИНТЕНСИВЫ</b>\n\n`;

        groupedPrograms.intensive.forEach((p, i) => {
          // Форматируем дату начала
          const startDate = new Date(p.start_date);
          const endDate = p.end_date ? new Date(p.end_date) : null;

          let dateRange = formatDate(startDate);
          if (endDate) {
            dateRange += ` — ${formatDate(endDate)}`;
          }

          msg += `${i + 1}. <b>${p.title}</b>\n`;
          msg += `   📅 <i>${dateRange}</i>\n`;

          // Парсим расписание интенсива - улучшенная версия
          if (p.schedule) {
            if (p.schedule.includes('—')) {
              // Если это уже отформатированное расписание с тире
              const lines = p.schedule.split('\n');
              lines.forEach((line: string) => {
                if (line.includes('—')) {
                  // Убираем HTML теги для чистоты
                  const cleanLine = line.replace(/<[^>]*>/g, '');
                  msg += `   ⏰ ${cleanLine}\n`;
                }
              });
            } else {
              // Если это просто список дат, добавляем заглушку
              msg += `   ⏰ Расписание уточняется\n`;
            }
          } else {
            msg += `   ⏰ Расписание не указано\n`;
          }

          msg += `   👥 ${p.current_participants}/${p.max_participants}\n`;
          msg += `   💰 ${p.price} ₽\n`;
          if (p.group_link) {
            msg += `   🔗 <a href="${p.group_link}">Ссылка на чат</a>\n`;
          }
          msg += `\n`;
        });

        msg += `\n`;
      }

      // ====================
      // 👥 ГРУППОВЫЕ ЗАНЯТИЯ
      // ====================
      if (groupedPrograms.group.length > 0) {
        msg += `👥 <b>ГРУППОВЫЕ ЗАНЯТИЯ</b>\n\n`;

        groupedPrograms.group.forEach((p, i) => {
          const startDate = new Date(p.start_date);

          msg += `${i + 1}. <b>${p.title}</b>\n`;
          msg += `   📅 Старт: <i>${formatDate(startDate)}</i>\n`;
          msg += `   ⏰ ${p.schedule}\n`;
          msg += `   👥 ${p.current_participants}/${p.max_participants}\n`;
          msg += `   💰 ${p.price} ₽\n\n`;
        });

        msg += `\n`;
      }

      // ====================
      // 🎪 ОТКРЫТЫЕ ГРУППЫ
      // ====================
      if (groupedPrograms.open_group.length > 0) {
        msg += `🎪 <b>ОТКРЫТЫЕ ГРУППЫ</b>\n\n`;

        groupedPrograms.open_group.forEach((p, i) => {
          const startDate = new Date(p.start_date);

          msg += `${i + 1}. <b>${p.title}</b>\n`;
          msg += `   📅 Старт: <i>${formatDate(startDate)}</i>\n`;
          msg += `   ⏰ ${p.schedule}\n`;
          msg += `   💰 Цикл: ${p.price} ₽ / Разово: ${p.single_price} ₽\n`;
          msg += `   👥 ${p.current_participants}/${p.max_participants}\n\n`;
        });

        msg += `\n`;
      }

      // ====================
      // 👠 ИНДИВИДУАЛЬНЫЕ
      // ====================
      if (groupedPrograms.individual.length > 0) {
        msg += `👠 <b>ИНДИВИДУАЛЬНЫЕ ЗАНЯТИЯ</b>\n\n`;

        groupedPrograms.individual.forEach((p, i) => {
          const duration = p.duration_minutes === 60 ? '1 час' :
            p.duration_minutes === 90 ? '1,5 часа' :
              `${p.duration_minutes} мин`;

          msg += `${i + 1}. <b>${p.title}</b>\n`;
          msg += `   ⏱ Длительность: ${duration}\n`;
          msg += `   💰 ${p.price} ₽\n`;
          msg += `   👥 ${p.current_participants}/${p.max_participants}\n\n`;
        });
      }

      // ====================
      // ⚠️ ПРЕДУПРЕЖДЕНИЯ О ПЕРЕСЕЧЕНИЯХ
      // ====================
      const warnings = this.findScheduleConflicts(activePrograms);
      if (warnings.length > 0) {
        msg += `\n⚠️ <b>Внимание! Возможные пересечения:</b>\n`;
        warnings.forEach(warning => {
          msg += `• ${warning}\n`;
        });
      }

      // ====================
      // 📊 СТАТИСТИКА
      // ====================
      const totalParticipants = activePrograms.reduce((sum, p) => sum + p.current_participants, 0);
      const totalCapacity = activePrograms.reduce((sum, p) => sum + p.max_participants, 0);
      const occupancyRate = totalCapacity > 0 ? Math.round((totalParticipants / totalCapacity) * 100) : 0;

      msg += `\n📊 <b>Общая статистика:</b>\n`;
      msg += `• Всего активных занятий: ${activePrograms.length}\n`;
      msg += `• Участников: ${totalParticipants}/${totalCapacity} (${occupancyRate}%)\n`;
      msg += `• Интенсивы: ${groupedPrograms.intensive.length}\n`;
      msg += `• Групповые: ${groupedPrograms.group.length}\n`;
      msg += `• Открытые группы: ${groupedPrograms.open_group.length}\n`;
      msg += `• Индивидуальные: ${groupedPrograms.individual.length}\n`;

      await this.bot.sendMessage(chatId, msg, {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "🔄 Обновить", callback_data: "admin_my_schedule" }],
            [{ text: "🏡 В админку", callback_data: "admin_panel" }]
          ]
        }
      });

    } catch (error) {
      console.error("Error showing admin schedule:", error);
      await this.bot.sendMessage(chatId, "❌ Ошибка загрузки расписания", {
        reply_markup: {
          inline_keyboard: [
            [{ text: "🏡 В админку", callback_data: "admin_panel" }]
          ]
        }
      });
    }
  }

  // ====================
  // 🔧 ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ
  // ====================

  private findScheduleConflicts(programs: any[]): string[] {
    const warnings: string[] = [];

    // Собираем все занятия с временем
    const timeSlots: Array<{
      programTitle: string;
      date: Date;
      time: string;
      duration: number;
      type: string;
    }> = [];

    programs.forEach(program => {
      // Обрабатываем расписание интенсива
      if (program.type === 'intensive' && program.start_date && program.end_date) {
        const startDate = new Date(program.start_date);
        const endDate = new Date(program.end_date);
        const daysDiff = Math.floor((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));

        // Парсим расписание интенсива
        if (program.schedule && program.schedule.includes('Расписание интенсива:')) {
          const scheduleLines = program.schedule.split('\n').filter((line: string | string[]) =>
            line.includes('—') && line.includes('<b>')
          );

          scheduleLines.forEach((line: string, index: number) => {
            const cleanLine = line.replace(/<[^>]*>/g, '');
            const parts = cleanLine.split('—');
            if (parts.length >= 2) {
              const dateTimeStr = parts[0].trim();
              const timeStr = parts[1].trim();

              // Пытаемся извлечь время
              const timeMatch = timeStr.match(/(\d{1,2}):(\d{2})/);
              if (timeMatch) {
                const date = new Date(startDate);
                date.setDate(startDate.getDate() + index);
                date.setHours(parseInt(timeMatch[1]), parseInt(timeMatch[2]));

                timeSlots.push({
                  programTitle: program.title,
                  date: date,
                  time: timeStr,
                  duration: program.duration_minutes || 90,
                  type: program.type
                });
              }
            }
          });
        }
      }

      // Обрабатываем регулярные занятия (группы и открытые группы)
      if (['group', 'open_group'].includes(program.type) && program.schedule) {
        // Парсим расписание вида "Вт 19:30–21:00, Чт 19:00–20:30"
        const scheduleParts = program.schedule.split(',').map((s: string) => s.trim());

        scheduleParts.forEach((part: string) => {
          // Пример: "Вт 19:30–21:00"
          const match = part.match(/(\S+)\s+(\d{1,2}:\d{2})–(\d{1,2}:\d{2})/);
          if (match) {
            const [, dayOfWeek, startTime, endTime] = match;

            // Здесь можно было бы вычислить дату на основе дня недели и start_date
            // но это сложнее, так как нужно учитывать недельный цикл
            // Для простоты пока пропускаем
          }
        });
      }
    });

    // Проверяем пересечения по времени (упрощенная проверка)
    for (let i = 0; i < timeSlots.length; i++) {
      for (let j = i + 1; j < timeSlots.length; j++) {
        const slot1 = timeSlots[i];
        const slot2 = timeSlots[j];

        // Проверяем, что занятия в один день
        if (slot1.date.toDateString() === slot2.date.toDateString()) {
          warnings.push(`${slot1.programTitle} и ${slot2.programTitle} могут пересекаться ${formatDate(slot1.date)}`);
        }
      }
    }

    return warnings;
  }

  // Добавьте эту функцию для форматирования дат
  private formatProgramDate(date: Date): string {
    const options: Intl.DateTimeFormatOptions = {
      weekday: 'short',
      day: 'numeric',
      month: 'long'
    };
    return date.toLocaleDateString('ru-RU', options);
  }

  async listPrograms(chatId: number, userId?: number) {
    if (!await this.checkAccess(chatId, userId)) return;

    const programs = await this.programService.getAllActive();

    if (!programs.length) {
      await this.bot.sendMessage(chatId, "📭 Активностей пока нет.");
      return;
    }

    let msg = `📋 <b>Созданные активности</b>\n\n`;

    programs.forEach(p => {
      msg += `• <b>${p.title}</b>\n`;
      msg += `   ID: #${p.id}\n`;
      msg += `   📅 ${p.start_date}\n\n`;
    });

    await this.bot.sendMessage(chatId, msg, {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [[{ text: "🔙 Назад", callback_data: "admin_activities" }]]
      }
    });
  }

  async deleteProgramMenu(chatId: number, userId?: number) {
    if (!await this.checkAccess(chatId, userId)) return;

    const programs = await this.programService.getAllActive();

    if (!programs.length) {
      await this.bot.sendMessage(chatId, "Сейчас нет активных занятий.");
      return;
    }

    const keyboard = programs.map(p => [
      {
        text: buttonLabel(p.title),
        callback_data: `admin_delete_${p.id}`
      }
    ]);

    keyboard.push([{ text: "🔙 Назад", callback_data: "admin_activities" }]);

    await this.bot.sendMessage(chatId, "Какое занятие скрыть?", {
      reply_markup: { inline_keyboard: keyboard }
    });
  }


  async confirmHideProgram(chatId: number, programId: number, userId: number, messageId?: number) {
    if (!await this.checkAccess(chatId, userId)) return;
    const program = await this.programService.getById(programId);
    if (!program || program.status === 'deleted') {
      await this.bot.sendMessage(chatId, 'Занятие уже скрыто или не найдено.');
      return;
    }
    await this.showApplicationScreen(chatId,
      `<b>Скрыть «${escapeHtml(program.title)}»?</b>\n\n` +
      'Новые записи закроются, а подтверждённые сохранятся. Если есть активные брони или переводы на проверке, их нужно обработать перед скрытием.',
      [
        [{ text: 'Да, скрыть занятие', callback_data: `admin_remove_${programId}` }],
        [{ text: '← К занятиям', callback_data: 'admin_activities' }],
      ], messageId);
  }

  async deleteProgramById(chatId: number, programId: number, userId: number, messageId?: number) {
    if (!await this.checkAccess(chatId, userId)) return;
    let text;
    try {
      text = await this.programService.deleteProgram(programId)
        ? 'Занятие скрыто из каталога.' : 'Занятие уже скрыто или не найдено.';
    } catch (error) {
      if (error && typeof error === 'object' && 'message' in error && error.message === 'program_has_open_payments') {
        text = 'У занятия есть активные брони или заявки. Проверь отмеченные переводы и дождись окончания неоплаченных броней.';
      } else {
        text = 'Не удалось скрыть занятие. Попробуй ещё раз.';
        console.error('Could not archive program');
      }
    }
    await this.showApplicationScreen(chatId, text, [
      [{ text: 'К переводам', callback_data: 'admin_applications' }],
      [{ text: '← К занятиям', callback_data: 'admin_activities' }],
    ], messageId);
  }

}
