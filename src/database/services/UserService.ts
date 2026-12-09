import { supabase } from '../supabase';
import { User } from '../models/User';

export class UserService {
  private tableName = 'users'; // Убедитесь, что это public.users

  async getOrCreate(telegramUser: any): Promise<User | null> {

    try {
      // 1. Ищем по telegram_id
      const { data: existingUser, error: fetchError } = await supabase
        .from(this.tableName)
        .select('*')
        .eq('telegram_id', telegramUser.id)
        .maybeSingle();

      if (fetchError) {
        console.error('User lookup failed', fetchError.code);
        return null;
      }
      if (existingUser) {
        return existingUser;
      }

      // 2. Если не нашли, создаём нового (НЕ указываем id!)
      const { data: newUser, error: createError } = await supabase
        .from(this.tableName)
        .insert({
          telegram_id: telegramUser.id,
          username: telegramUser.username,
          first_name: telegramUser.first_name || '',
          last_name: telegramUser.last_name || '',
          phone: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
          // id не указываем — пусть база сама назначает
        })
        .select()
        .single();

      if (createError) {
        // Если ошибка дубликата — пробуем найти ещё раз (гонка)
        if (createError.code === '23505') {
          console.log('⚠️ Конфликт при создании, пробуем найти...');
          const { data: retryUser } = await supabase
            .from(this.tableName)
            .select('*')
            .eq('telegram_id', telegramUser.id)
            .maybeSingle();

          if (retryUser) return retryUser;
        }

        console.error(`❌ Ошибка создания:`, createError.code);
        return null;
      }

      return newUser;
    } catch (error) {
      console.error('Could not load or create user');
      return null;
    }
  }

  async updatePhone(telegramId: number, phone: string): Promise<boolean> {
    try {

      // Нормализуем номер телефона
      let normalizedPhone = phone.replace(/[\s()-]/g, '');

      if (normalizedPhone.startsWith('8') && normalizedPhone.length === 11) {
        normalizedPhone = '+7' + normalizedPhone.substring(1);
      } else if (normalizedPhone.startsWith('7') && normalizedPhone.length === 11) {
        normalizedPhone = '+' + normalizedPhone;
      } else if (!normalizedPhone.startsWith('+')) {
        normalizedPhone = '+' + normalizedPhone;
      }


      if (!/^\+[1-9]\d{6,14}$/.test(normalizedPhone)) return false;
      const { data, error } = await supabase
        .from(this.tableName)
        .update({
          phone: normalizedPhone,
          phone_verified_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        })
        .eq('telegram_id', telegramId)
        .select('id')
        .maybeSingle();

      if (error) {
        console.error('Could not update phone', error.code);
        return false;
      }

      return data !== null;
    } catch (error) {
      console.error('Could not update phone');
      return false;
    }
  }

  async getByTelegramId(telegramId: number): Promise<User | null> {
    try {

      const { data, error } = await supabase
        .from(this.tableName)
        .select('*')
        .eq('telegram_id', telegramId)
        .single();

      if (error) {
        if (error.code !== 'PGRST116') console.error('User lookup failed', error.code);
        return null;
      }

      return data as User;
    } catch (error) {
      console.error('Could not look up user');
      return null;
    }
  }

}
