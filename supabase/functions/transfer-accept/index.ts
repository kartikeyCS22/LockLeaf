// Supabase Edge Function: transfer-accept
// Deploy:  supabase functions deploy transfer-accept
// Requires the default SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY secrets (provided automatically).
import { createClient } from 'npm:@supabase/supabase-js@2';
import { createTransferAcceptHandler } from '../_shared/transfer-accept-core.js';

const url = Deno.env.get('SUPABASE_URL');
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? Deno.env.get('SUPABASE_SECRET_KEY');
if (!url || !serviceKey) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be available to this function.');

const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
Deno.serve(createTransferAcceptHandler({ admin, bucket: 'vault-documents', log: (...a: unknown[]) => console.log('[transfer-accept]', ...a) }));
