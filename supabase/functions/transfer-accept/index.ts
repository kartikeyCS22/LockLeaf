// Supabase Edge Function: transfer-accept
// Deploy:  supabase functions deploy transfer-accept --no-verify-jwt
// The function checks the caller itself (it validates the user's session with the Auth server), so
// the platform's "Verify JWT" check must be off: it rejects tokens signed with the newer JWT signing keys.
// The service key comes from the secrets every function gets: SUPABASE_SECRET_KEYS (new API keys)
// or SUPABASE_SERVICE_ROLE_KEY (legacy). Nothing needs to be set by hand.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { createTransferAcceptHandler, resolveServiceKey } from '../_shared/transfer-accept-core.js';

const log = (...a: unknown[]) => console.log('[transfer-accept]', ...a);
const url = Deno.env.get('SUPABASE_URL');
const found = resolveServiceKey((name: string) => Deno.env.get(name));
if (!url || !found) log('No SUPABASE_URL or service key available; every request will answer "misconfigured".');
const admin = url && found ? createClient(url, found.key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }) : null;
Deno.serve(createTransferAcceptHandler({ admin, bucket: 'vault-documents', log, keySource: found?.source ?? null }));
