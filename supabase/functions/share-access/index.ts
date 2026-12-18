// Supabase Edge Function: share-access (public; called by anonymous visitors of share.html)
// Deploy:  supabase functions deploy share-access --no-verify-jwt
// Visitors have no LockLeaf account, so the platform's "Verify JWT" check must be off; the link token
// is the credential and every rule is enforced by svc_resolve_share in the database.
// The service key comes from SUPABASE_SECRET_KEYS (new API keys) or SUPABASE_SERVICE_ROLE_KEY (legacy).
import { createClient } from 'npm:@supabase/supabase-js@2';
import { createShareAccessHandler } from '../_shared/share-access-core.js';
import { resolveServiceKey } from '../_shared/transfer-accept-core.js';

const log = (...a: unknown[]) => console.log('[share-access]', ...a);
const url = Deno.env.get('SUPABASE_URL');
const found = resolveServiceKey((name: string) => Deno.env.get(name));
if (!url || !found) log('No SUPABASE_URL or service key available; every request will answer "misconfigured".');
const admin = url && found ? createClient(url, found.key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }) : null;
Deno.serve(createShareAccessHandler({ admin, bucket: 'vault-documents', keySource: found?.source ?? null, log }));
