import type { Application } from '../database/models/Application';
import type { Program } from '../database/models/Program';

const studioClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function studioDate(): string {
  return studioClock.format(new Date()).slice(0, 10);
}

export function isUpcomingSession(session: { session_date: string; session_time: string }): boolean {
  const [today, time] = studioClock.format(new Date()).split(' ');
  const startsAt = /^([0-9]{1,2}:[0-9]{2})/.exec(String(session.session_time))?.[1].padStart(5, '0') ?? '';
  return session.session_date > today || (session.session_date === today &&
    /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(startsAt) && startsAt > time);
}

const studioDeadline = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});

export function formatStudioDeadline(timestamp: string): string {
  return `${studioDeadline.format(new Date(timestamp))} мск`;
}

export function isProgramOpen(program: Program): boolean {
  return program.status === 'active' && (!program.end_date || program.end_date >= studioDate());
}

export function isLatePayment(app: Application): boolean {
  return Boolean(app.payment_hold_until && app.payment_reported_at &&
    Date.parse(app.payment_reported_at) > Date.parse(app.payment_hold_until));
}

export function paymentState(app: Application): 'confirmed' | 'closed' | 'review' | 'expired' | 'reserved' {
  if (app.status === 'paid') return 'confirmed';
  if (app.status === 'rejected') return 'closed';
  if (!app.payment_hold_until || app.payment_reported_at) return 'review';
  return Date.parse(app.payment_hold_until) > Date.now() ? 'reserved' : 'expired';
}

export function parsePage(value: string): number | undefined {
  if (!/^\d{1,4}$/.test(value)) return;
  return Number(value);
}

export function bookingErrorMessage(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('message' in error)) return;
  switch (error.message) {
    case 'program_unavailable': return 'Занятие уже закрыто для записи.';
    case 'invalid_sessions': return 'Выбранные даты больше недоступны.';
    case 'no_places': return 'На выбранное занятие больше нет свободных мест.';
    case 'price_changed': return 'Стоимость занятия изменилась. Уточните сумму у Ани.';
    case 'duplicate_booking': return 'У ученика уже есть подтверждённая запись на эту программу.';
    case 'application_closed': return 'Заявка уже закрыта.';
    case 'application_missing': return 'Заявка не найдена.';
    case 'payment_hold_open': return 'У тебя уже есть бронь к оплате. Открой её в разделе «Мои занятия».';
    case 'payment_review_limit': return 'Сейчас у тебя три заявки на проверке. Дождись ответа Ани.';
    case 'payment_not_reported': return 'Ученица ещё не отметила перевод.';
    case 'payment_too_old': return 'Срок брони давно закончился. Если перевод был, напиши Ане и укажи номер брони.';
  }
}
