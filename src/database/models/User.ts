export interface User {
  id: number;
  telegram_id: number;
  username?: string;
  first_name?: string;
  last_name?: string;
  phone?: string;
  phone_verified_at?: string | null;
  created_at: string;
  updated_at: string;
}