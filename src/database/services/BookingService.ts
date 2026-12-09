import { supabase } from '../supabase';
import { Booking, BookingWithRelations } from '../models/Booking';

export class BookingService {
  async confirmPayment(applicationId: number): Promise<Booking | null> {
    const { data, error } = await supabase.rpc('dancebot_confirm_payment', {
      p_application_id: applicationId,
    });
    if (error) throw error;
    return data as Booking | null;
  }

  async getAll(): Promise<BookingWithRelations[]> {
    // Try relation select first
    let result = await supabase
      .from('bookings')
      .select(`
    *,
    programs:programs (
      id,
      title,
      type,
      schedule,
        single_price,
      duration_minutes,
      max_participants,
      current_participants,
      group_link,
      status
    ),
      users:users (
        telegram_id,
        first_name,
        last_name,
        username
      )
  `)
      .eq('programs.status', 'active')
      .order('created_at', { ascending: false });


    // If PostgREST complains about missing user columns, retry without last_name
    if (result.error && result.error.code === '42703' && result.error.message && result.error.message.includes('users_1.last_name')) {
      console.warn('BookingService.getAll: users.last_name not found, retrying without last_name');
      result = await supabase
        .from('bookings')
        .select(`
          *,
          programs:programs(title, type),
          users:users(telegram_id, first_name)
        `)
        .order('created_at', { ascending: false });
    }

    const { data, error } = result as any;

    if (error || !data) {
      if (error) console.warn('BookingService.getAll: relation select error', error);
      // Fallback to plain select
      const { data: plain } = await supabase
        .from('bookings')
        .select('*')
        .order('created_at', { ascending: false });

      const bookingsPlain = (plain as BookingWithRelations[]) || [];

      // Batch-fetch related programs and users to attach relations for formatting
      try {
        const programIds = Array.from(new Set(bookingsPlain.map(b => b.program_id).filter(Boolean)));
        if (programIds.length > 0) {
          const { data: progs } = await supabase
            .from('programs')
            .select('id, title, type, status')
            .in('id', programIds as any[]);

          const progMap: Record<number, any> = {};
          (progs || []).forEach((p: any) => { progMap[p.id] = p; });
          bookingsPlain.forEach(b => { if (progMap[b.program_id]) b.programs = progMap[b.program_id]; });
        }

        const userIds = Array.from(new Set(bookingsPlain.map(b => b.user_id).filter(Boolean)));
        if (userIds.length > 0) {
          // Try to fetch common user columns (including username) and attach
          const { data: users } = await supabase
            .from('users')
            .select('id, telegram_id, username, first_name')
            .in('id', userIds as any[]);

          const userMap: Record<number, any> = {};
          (users || []).forEach((u: any) => { userMap[u.id] = u; });
          bookingsPlain.forEach(b => { if (userMap[b.user_id]) b.users = userMap[b.user_id]; });
        }
      } catch (e) {
        console.warn('BookingService.getAll: failed to attach relations on fallback', e);
      }

      return bookingsPlain;
    }

    return data as BookingWithRelations[] || [];
  }

  async getStats(): Promise<{
    total: number;
    totalAmount: number;
    byType: {
      group: number;
      individual: number;
      open_single: number;
      open_full: number;
      intensive: number;
    };
  }> {
    // Fetch bookings with program info to compute breakdowns
    const { data } = await supabase
      .from('bookings')
      .select('*, programs:programs(id, type, price, single_price)');

    if (!data) {
      return {
        total: 0,
        totalAmount: 0,
        byType: { group: 0, individual: 0, open_single: 0, open_full: 0, intensive: 0 }
      };
    }

    const total = data.length;
    const totalAmount = data.reduce((sum: number, booking: any) => sum + (booking.amount || 0), 0);

    const byType = {
      group: 0,
      individual: 0,
      open_single: 0,
      open_full: 0,
      intensive: 0
    };

    data.forEach((b: any) => {
      const prog = b.programs;
      const amount = Number(b.amount || 0);
      if (!prog || !prog.type) return;

      switch (prog.type) {
        case 'group':
          byType.group += amount;
          break;
        case 'individual':
          byType.individual += amount;
          break;
        case 'intensive':
          byType.intensive += amount;
          break;
        case 'open_group':
          // Distinguish single vs full by comparing amount to program.single_price (if available)
          if (prog.single_price && amount === Number(prog.single_price)) {
            byType.open_single += amount;
          } else {
            byType.open_full += amount;
          }
          break;
        default:
          break;
      }
    });

    return { total, totalAmount, byType };
  }

  async markAsAttended(bookingId: number): Promise<void> {
    await supabase
      .from('bookings')
      .update({
        attended: true,
        updated_at: new Date().toISOString()
      })
      .eq('id', bookingId);
  }

  async getByUserId(userId: number, page: number, pageSize: number): Promise<BookingWithRelations[]> {
    const { data, error } = await supabase
      .from('bookings')
      .select('*, programs:programs!inner(id, title, type, schedule, status, group_link)')
      .eq('user_id', userId)
      .in('status', ['confirmed', 'paid'])
      .order('id', { ascending: false })
      .range(page * pageSize, (page + 1) * pageSize);
    if (error) throw error;
    return (data ?? []) as BookingWithRelations[];
  }

  async getConfirmedByUser(userId: number) {
    const { data } = await supabase
      .from("bookings")
      .select(`
      *,
      programs:programs(title),
      next_session:program_sessions(session_date, session_time)
    `)
      .eq("user_id", userId)
      .eq("status", "confirmed");

    return data || [];
  }

  async getBookingSessions(bookingId: number) {
    const { data, error } = await supabase
      .from("booking_sessions")
      .select("session_id, program_sessions(session_date, session_time)")
      .eq("booking_id", bookingId);

    if (error) throw error;
    return data;
  }


  // Проверка, есть ли у пользователя уже активная запись на эту программу
  async hasActiveBooking(userId: number, programId: number): Promise<boolean> {
    const { data, error } = await supabase
      .from('bookings')
      .select('id')
      .eq('user_id', userId)
      .eq('program_id', programId)
      .in('status', ['confirmed', 'paid']) // Проверяем только активные статусы
      .limit(1);

    if (error) throw error;

    return !!data && data.length > 0;
  }

}