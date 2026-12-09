import { supabase } from '../supabase';
import { Program } from '../models/Program';
import { studioDate } from '../../utils/bookingRules';

export interface AvailableSession {
  id: number;
  session_date: string;
  session_time: string;
  free_places: number;
}

export class ProgramService {
  async getAllActive(): Promise<Program[]> {
    const { data, error } = await supabase
      .from("programs")
      .select("*")
      .eq("status", "active")
      .or(`end_date.is.null,end_date.gte.${studioDate()}`)
      .order("start_date", { ascending: true })
      .order("id");

    if (error) throw error;
    return (data ?? []) as Program[];
  }


  async getById(id: number): Promise<Program | null> {
    const { data } = await supabase
      .from('programs')
      .select('*')
      .eq('id', id)
      .single();

    return data as Program | null;
  }

  async getByType(type: Program['type']): Promise<Program[]> {
    const { data } = await supabase
      .from('programs')
      .select('*')
      .eq('type', type)
      .eq('status', 'active')
      .order('start_date', { ascending: true });

    return data as Program[] || [];
  }

  async createProgram(program: object, sessions: { date: string; time: string }[]) {
    const { data, error } = await supabase.rpc('dancebot_create_program', {
      p_program: program,
      p_sessions: sessions.map(session => ({ session_date: session.date, session_time: session.time })),
    });
    if (error) throw new Error('Could not save program and schedule');
    return data;
  }

  async deleteProgram(id: number): Promise<boolean> {
    const { data, error } = await supabase.rpc('dancebot_archive_program', { p_program_id: id });
    if (error) throw error;
    return data === true;
  }

  async getSessions(programId: number) {
    const { data, error } = await supabase
      .from("program_sessions")
      .select("*")
      .eq("program_id", programId)
      .order("session_date");

    if (error) {
      console.error("getSessions error:", error);
      return [];
    }

    return data;
  }

  async getAvailablePlaces(programId: number): Promise<number> {
    const { data, error } = await supabase.rpc('dancebot_available_places', {
      p_program_id: programId, p_session_id: null, p_ignore_application: null,
    });
    if (error) throw error;
    return data ?? 0;
  }

  async getSessionAvailability(programId: number): Promise<AvailableSession[]> {
    const { data, error } = await supabase.rpc('dancebot_session_availability', { p_program_id: programId });
    if (error) throw error;
    return data ?? [];
  }

  async getUpcomingSessions() {
    const { data, error } = await supabase
      .from("program_sessions")
      .select(`
      id,
      session_date,
      session_time,
      program:programs(
        id,
        title,
        type,
        schedule,
        duration_minutes,
        price,
        single_price,
        max_participants,
        current_participants
      )
    `)
      .gte("session_date", new Date().toISOString().split("T")[0])
      .order("session_date", { ascending: true });

    if (error) {
      console.error("getUpcomingSessions error:", error);
      return [];
    }

    return data || [];
  }

  async getUpcomingSessionsByProgram(programId: number) {
    const { data } = await supabase
      .from("program_sessions")
      .select("*")
      .eq("program_id", programId)
      .gte("session_date", new Date().toISOString().split("T")[0])
      .order("session_date", { ascending: true });

    return data || [];
  }
  
  async completePastIntensives(): Promise<void> {
    const today = new Date().toISOString().split('T')[0];

    const { error } = await supabase
      .from('programs')
      .update({
        status: 'completed',
        updated_at: new Date().toISOString()
      })
      .eq('type', 'intensive')
      .eq('status', 'active')
      .lt('end_date', today); // end_date < сегодня

    if (error) {
      console.error('Error completing past intensives:', error);
    }
  }


}