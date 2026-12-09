import { supabase } from '../supabase';
import { Application, ApplicationWithRelations } from '../models/Application';

export class ApplicationService {
  async reserve(data: Omit<Application, 'id' | 'created_at' | 'updated_at'>): Promise<Application> {
    const { data: result, error } = await supabase.rpc('dancebot_reserve_payment', { p_application: data });
    if (error) throw error;
    return result;
  }

  async reportPayment(id: number, userId: number): Promise<{ application: Application; changed: boolean }> {
    const { data, error } = await supabase.rpc('dancebot_report_payment', {
      p_application_id: id, p_user_id: userId,
    });
    if (error) throw error;
    return data;
  }

  async releaseReservation(id: number, userId: number): Promise<boolean> {
    const { data, error } = await supabase.rpc('dancebot_release_reservation', {
      p_application_id: id, p_user_id: userId,
    });
    if (error) throw error;
    return data === true;
  }

  async getPending(page: number, pageSize: number): Promise<{ applications: ApplicationWithRelations[]; count: number }> {
    const { data, count, error } = await supabase
      .from('applications')
      .select('*, programs:programs(id, title, type, price, max_participants, current_participants)', { count: 'exact' })
      .in('status', ['pending', 'approved'])
      .or('payment_hold_until.is.null,payment_reported_at.not.is.null')
      .order('created_at')
      .order('id')
      .range(page * pageSize, (page + 1) * pageSize - 1);
    if (error) throw error;
    return { applications: (data ?? []) as ApplicationWithRelations[], count: count ?? 0 };
  }

  async getForUser(id: number, userId: number): Promise<ApplicationWithRelations | null> {
    const { data, error } = await supabase
      .from('applications')
      .select('*, programs(*)')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    return data as ApplicationWithRelations | null;
  }

  async getById(id: number): Promise<ApplicationWithRelations | null> {
    // First do a plain select to get the application row (avoids relation alias issues)
    const { data: appRow, error: appErr } = await supabase
      .from('applications')
      .select(`
      *,
      programs (*)
    `)
      .eq('id', id)
      .single();

    if (appErr || !appRow) {
      if (appErr) console.warn('ApplicationService.getById: plain select error', appErr);
      return null;
    }

    const application = appRow as ApplicationWithRelations;

    // Fetch program relation separately
    try {
      const { data: prog } = await supabase
        .from('programs')
        .select('id, title, type, price, max_participants, current_participants, schedule, group_link')
        .eq('id', (application as any).program_id)
        .single();

      if (prog) application.programs = prog as any;
    } catch (e) {
      console.warn('ApplicationService.getById: failed to fetch program relation', e);
    }

    // Fetch user relation separately (if user_id exists)
    if ((application as any).user_id) {
      try {
        const { data: user } = await supabase
          .from('users')
          .select('telegram_id, username, first_name, last_name')
          .eq('id', (application as any).user_id)
          .single();

        if (user) application.users = user as any;
      } catch (e) {
        console.warn('ApplicationService.getById: failed to fetch user relation', e);
      }
    }

    return application as ApplicationWithRelations;
  }

  async reject(id: number, adminNotes?: string): Promise<boolean> {
    const { data, error } = await supabase
      .from('applications')
      .update({ status: 'rejected', admin_notes: adminNotes, updated_at: new Date().toISOString() })
      .eq('id', id)
      .in('status', ['pending', 'approved'])
      .or('payment_hold_until.is.null,payment_reported_at.not.is.null')
      .select('id')
      .maybeSingle();
    if (error) throw error;
    return data !== null;
  }

  async getStats(): Promise<{
    total: number;
    pending: number;
    approved: number;
    paid: number;
    rejected: number;
    totalAmount: number;
  }> {
    const { data } = await supabase
      .from('applications')
      .select('*');

    if (!data) {
      return { total: 0, pending: 0, approved: 0, paid: 0, rejected: 0, totalAmount: 0 };
    }

    const total = data.length;
    const pending = data.filter(a => ['pending', 'approved'].includes(a.status) && (!a.payment_hold_until || a.payment_reported_at)).length;
    const approved = data.filter(a => a.status === 'approved').length;
    const paid = data.filter(a => a.status === 'paid').length;
    const rejected = data.filter(a => a.status === 'rejected').length;
    const totalAmount = data.filter(a => a.status === 'paid').reduce((sum, app) => sum + (app.amount || 0), 0);

    return { total, pending, approved, paid, rejected, totalAmount };
  }

  async getUserApplications(
    userId: number, page: number, pageSize: number, openOnly = false,
  ): Promise<ApplicationWithRelations[]> {
    let query = supabase.from('applications').select('*, programs(*)').eq('user_id', userId);
    if (openOnly) {
      query = query.in('status', ['pending', 'approved'])
        .or(`payment_hold_until.is.null,payment_reported_at.not.is.null,payment_hold_until.gt.${new Date().toISOString()}`);
    } else {
      query = query.neq('status', 'paid');
    }
    const { data, error } = await query.order('id', { ascending: false }).range(page * pageSize, (page + 1) * pageSize);
    if (error) throw error;
    return (data ?? []) as ApplicationWithRelations[];
  }

  async getOpenForProgram(userId: number, programId: number): Promise<Application | null> {
    const { data, error } = await supabase
      .from('applications')
      .select('*')
      .eq('user_id', userId)
      .eq('program_id', programId)
      .in('status', ['pending', 'approved'])
      .or(`payment_hold_until.is.null,payment_reported_at.not.is.null,payment_hold_until.gt.${new Date().toISOString()}`)
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return data as Application | null;
  }
}
