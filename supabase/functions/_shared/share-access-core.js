// LockLeaf 3.0 · public share-link access (runs inside the share-access Edge Function).
// Anonymous visitors send the link token (and password, if any). Every rule — revocation, expiry,
// password, lockout after repeated failures, download permission and download limit — is enforced
// by svc_resolve_share in the database. Only then is a 60-second signed URL created.
import { corsHeaders, json } from './transfer-accept-core.js';

const META_FIELDS = ['name', 'file_size', 'file_type', 'file_extension', 'allow_download', 'expires_at', 'label'];
const SIGNED_URL_SECONDS = 60;

export function clientIp(req) {
  const h = req.headers;
  return (h.get('x-forwarded-for') || '').split(',')[0].trim() || h.get('cf-connecting-ip') || h.get('x-real-ip') || null;
}

export async function resolveShare({ admin, token, password, action, ip, userAgent, bucket = 'vault-documents' }) {
  if (!['meta', 'open', 'download'].includes(action)) return { status: 'bad_request' };
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return { status: 'not_found' };
  const { data, error } = await admin.rpc('svc_resolve_share', {
    p_token: token, p_password: typeof password === 'string' && password ? password.slice(0, 128) : null,
    p_action: action, p_ip: ip ? String(ip).slice(0, 64) : null, p_user_agent: userAgent ? String(userAgent).slice(0, 300) : null });
  if (error || !data) return { status: 'error' };
  if (data.status !== 'ok') return { status: data.status, name: data.status === 'password_required' ? data.name : undefined };
  const meta = Object.fromEntries(META_FIELDS.map(k => [k, data[k]]));
  if (action === 'meta') return { status: 'ok', ...meta };
  const { data: signed, error: signError } = await admin.storage.from(bucket)
    .createSignedUrl(data.storage_path, SIGNED_URL_SECONDS, action === 'download' ? { download: data.name } : undefined);
  if (signError || !signed?.signedUrl) return { status: 'error' };
  return { status: 'ok', ...meta, url: signed.signedUrl, url_expires_in: SIGNED_URL_SECONDS };
}

export function createShareAccessHandler({ admin, bucket = 'vault-documents' }) {
  return async req => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
    if (req.method !== 'POST') return json({ status: 'method_not_allowed' }, 405);
    let body;
    try { body = await req.json(); } catch { return json({ status: 'bad_request' }, 400); }
    const out = await resolveShare({ admin, bucket, token: body?.token, password: body?.password, action: body?.action || 'meta',
                                     ip: clientIp(req), userAgent: req.headers.get('user-agent') });
    return json(out, out.status === 'error' ? 500 : 200);
  };
}
