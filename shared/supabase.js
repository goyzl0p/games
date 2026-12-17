// Shared Supabase project for all games.
// Each game uses its own Realtime channel prefix.
// The publishable (anon) key is public. Never put a service_role key here.

import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

export const SUPABASE_URL = "https://gmbmuijfvdnllwxhyjkn.supabase.co";
export const SUPABASE_ANON_KEY = "sb_publishable_tNBImSlfHzpzilFwHv0X-g_MtyiUNLi";

export function createSupabase() {
  return createClient(
    SUPABASE_URL.trim().replace(/\/$/, ""),
    SUPABASE_ANON_KEY.trim(),
    {
      auth: { persistSession: false, autoRefreshToken: false },
      // Limit outgoing messages. Drawing sends points in batches.
      realtime: { params: { eventsPerSecond: 20 } },
    }
  );
}
