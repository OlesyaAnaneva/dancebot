import { createClient, type WebSocketLikeConstructor } from '@supabase/supabase-js';
import WebSocket from 'ws';
import { config } from '../config';

export const supabase = createClient(config.supabaseUrl, config.supabaseKey, {
  auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  // ws supports the Realtime transport API, but declares its event types separately.
  realtime: typeof globalThis.WebSocket === 'undefined'
    ? { transport: WebSocket as unknown as WebSocketLikeConstructor }
    : undefined,
  global: {
    fetch: (input, init) => {
      const timeout = AbortSignal.timeout(12_000);
      return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout });
    },
  },
});
