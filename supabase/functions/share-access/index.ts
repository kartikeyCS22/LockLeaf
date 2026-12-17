// Supabase Edge Function: share-access (public; called by anonymous visitors of share.html)
// Deploy:  supabase functions deploy share-access --no-verify-jwt
import { createClient } from 'npm:@supabase/supabase-js@2';
import { createShareAccessHandler } from '../_shared/share-access-core.js';

const url = Deno.env.get('SUPABASE_URL');
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? Deno.env.get('SUPABASE_SECRET_KEY');
if (!url || !serviceKey) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be available to this function.');

const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
Deno.serve(createShareAccessHandler({ admin, bucket: 'vault-documents' }));
