import { createClient } from '@supabase/supabase-js'

const env = (import.meta.env ?? (typeof process !== 'undefined' ? process.env : {})) as Record<string, string | undefined>
const url = env.VITE_SUPABASE_URL
const anonKey = env.VITE_SUPABASE_ANON_KEY

if (!url || !anonKey) {
  throw new Error('Missing VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY env vars')
}

export const supabase = createClient(url, anonKey)
