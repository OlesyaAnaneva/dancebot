import { supabase } from '../supabase';
import { config } from '../../config';
import { isTelegramId } from '../../utils/telegramIdentity';

async function collectRows<T extends { id: number | string }>(
  load: (after: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<T[]> {
  const rows: T[] = [];
  let after = 0;
  for (;;) {
    const { data, error } = await load(after);
    if (error) throw error;
    if (!data?.length) return rows;
    const next = Number(data[data.length - 1].id);
    if (!Number.isSafeInteger(next) || next <= after) throw new Error('Invalid broadcast audience page');
    rows.push(...data);
    after = next;
  }
}

export class AdminService {
  isAdmin(telegramId: number): boolean {
    return isTelegramId(telegramId) && telegramId === Number(config.annaTelegramId);
  }

  async getAdminIds(): Promise<number[]> {
    const id = Number(config.annaTelegramId);
    return this.isAdmin(id) ? [id] : [];
  }

  async getAllUsers() {
    const { data } = await supabase
      .from("users")
      .select("telegram_id");

    return data || [];
  }
  async getUsersBySegment(segment: string): Promise<number[]> {
    let users: { id: number | string; telegram_id: number | string | null }[];
    if (segment === 'all') {
      users = await collectRows(after => supabase.from('users').select('id, telegram_id')
        .gt('id', after).order('id').limit(500));
    } else {
      const program = /^program_([1-9]\d*)$/.exec(segment);
      if (segment !== 'active' && (!program || !Number.isSafeInteger(Number(program[1])))) return [];
      const bookings = await collectRows<{ id: number | string; user_id: number | string | null }>(after => {
        let query = supabase.from('bookings').select('id, user_id')
          .eq('status', 'confirmed').gt('id', after).order('id').limit(500);
        if (program) query = query.eq('program_id', Number(program[1]));
        return query;
      });
      const ids = [...new Set(bookings.map(row => Number(row.user_id))
        .filter(id => Number.isSafeInteger(id) && id > 0))];
      users = [];
      for (let i = 0; i < ids.length; i += 100) {
        const batch = ids.slice(i, i + 100);
        users.push(...await collectRows(after => supabase.from('users').select('id, telegram_id')
          .in('id', batch).gt('id', after).order('id').limit(100)));
      }
    }
    return [...new Set(users.map(row => Number(row.telegram_id))
      .filter(id => Number.isSafeInteger(id) && id > 0))];
  }

  // async getUsersBySegment(segment: string): Promise<any[]> {
  //   try {
  //     switch (segment) {
  //       case 'all':
  //         return await this.getAllUsers();

  //       case 'group':
  //       case 'individual':
  //       case 'open_group':
  //       case 'intensive':
  //         return await this.getUsersByProgramType(segment);

  //       default:
  //         return await this.getAllUsers();
  //     }
  //   } catch (error) {
  //     console.error(`Error getting users for segment ${segment}:`, error);
  //     return [];
  //   }
  // }

  // private async getUsersByProgramType(type: string): Promise<any[]> {
  //   try {
  //     // Ищем пользователей через бронирования с учетом типа программы
  //     const { data: bookings, error } = await supabase
  //       .from('bookings')
  //       .select(`
  //         user_id,
  //         programs!inner(type)
  //       `)
  //       .eq('status', 'confirmed')
  //       .eq('programs.type', type);

  //     if (error) throw error;

  //     // Получаем ID пользователей
  //     const userIds = bookings.map(b => b.user_id).filter(id => id);
  //     if (userIds.length === 0) return [];

  //     // Получаем данные пользователей
  //     const { data: users, error: usersError } = await supabase
  //       .from('users')
  //       .select('telegram_id, username, first_name, last_name')
  //       .in('id', [...new Set(userIds)]); // Убираем дубликаты

  //     if (usersError) throw usersError;

  //     return users || [];
  //   } catch (error) {
  //     console.error(`Error getting users for program type ${type}:`, error);
  //     return [];
  //   }
  // }

  async getSegmentStats(): Promise<Record<string, number>> {
    const segments = ['all', 'group', 'individual', 'open_group', 'intensive'];
    const stats: Record<string, number> = {};

    for (const segment of segments) {
      try {
        const users = await this.getUsersBySegment(segment);
        stats[segment] = users.length;
      } catch (error) {
        console.error(`Error getting stats for segment ${segment}:`, error);
        stats[segment] = 0;
      }
    }

    return stats;
  }


}