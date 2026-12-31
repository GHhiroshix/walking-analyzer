import { createClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    // アクセストークンの自動更新とログイン保持を明示する（既定値と同じ）。
    // 解析APIへ送る直前にも期限を確認して更新する（sessionToken.mjs）。
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: true,
  },
})
