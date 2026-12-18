// LockLeaf 3.0 · transfer acceptance worker (runs inside the transfer-accept Edge Function).
// Plain JavaScript so the same code runs on Deno (deployed) and Node (local tests).
//
// Flow, for one authenticated recipient and one transfer:
//   1. svc_begin_transfer_accept  → locks the transfer row, re-checks recipient, status, expiry,
//      the 25 MB limit and the actual stored size of every source object, reserves quota and
//      hands out a short lease. Concurrent requests get "in_progress".
//   2. For each item: download the sender's object, hash it (SHA-256), copy it with the service
//      role into <recipient>/transfers/<id>.<ext>, download the copy and hash it again.
//      Matching hashes are recorded so an interrupted run can resume without copying again.
//   3. svc_complete_transfer_accept → registers recipient-owned documents and marks the transfer
//      accepted in ONE database transaction (quota re-checked under the per-user lock).
//   On any failure: unverified copies are removed, the lease is released (retryable errors return
//   the transfer to pending; permanent errors mark it failed) and leftovers are queued for cleanup.

export const TRANSFER_LIMIT_BYTES = 26214400;
export const TOO_LARGE_MESSAGE = 'File exceeds the 25 MB transfer limit. Please select a smaller file.';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-region',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};
export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

// The service (secret) key the platform gives every Edge Function. Projects that moved to the new
// publishable/secret API keys get SUPABASE_SECRET_KEYS, a JSON object of named keys; once their legacy
// keys are disabled, the legacy SUPABASE_SERVICE_ROLE_KEY no longer works. So the new key comes first.
export function resolveServiceKey(getEnv) {
  const raw = getEnv('SUPABASE_SECRET_KEYS');
  if (raw) {
    try {
      const keys = JSON.parse(raw);
      const key = typeof keys === 'string' ? keys : keys?.default || Object.values(keys || {}).find(v => typeof v === 'string' && v);
      if (key) return { key, source: 'SUPABASE_SECRET_KEYS' };
    } catch { /* not JSON: ignore and fall back */ }
  }
  for (const name of ['SUPABASE_SERVICE_ROLE_KEY', 'LOCKLEAF_SERVICE_KEY']) {
    const key = getEnv(name);
    if (key) return { key, source: name };
  }
  return null;
}

// True when an Auth/API error means the function's own key was refused (not the caller's session).
export const isKeyProblem = err => /api ?key|apikey|legacy|secret key|service.?role|no api key/i.test(`${err?.message || ''} ${err?.code || ''}`)
  && !/jwt|token|session/i.test(err?.code || '');

class TransferError extends Error {
  constructor(message, retryable) { super(message); this.retryable = retryable; }
}
const retryable = m => new TransferError(m, true);
const permanent = m => new TransferError(m, false);

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

async function rpc(admin, fn, args) {
  const { data, error } = await admin.rpc(fn, args);
  if (error) throw retryable(`Database error (${fn}): ${error.message}`);
  return data;
}

async function downloadBytes(admin, bucket, path) {
  const { data, error } = await admin.storage.from(bucket).download(path);
  if (error || !data) return null;
  return new Uint8Array(await data.arrayBuffer());
}

export async function acceptTransfer({ admin, userId, transferId, bucket = 'vault-documents', deadlineMs = 110000, log = () => {} }) {
  const started = Date.now();
  const begin = await rpc(admin, 'svc_begin_transfer_accept', { p_transfer_id: transferId, p_user_id: userId });
  if (begin?.status === 'already_accepted') return { status: 'accepted', already: true };
  if (begin?.status !== 'ok') return begin || { status: 'error' };

  const lease = begin.lease_token;
  const items = begin.items || [];
  const createdThisRun = [];   // copies created by this attempt and not yet verified
  const verifiedPaths = [];
  const results = [];

  try {
    for (const it of items) {
      if (it.verified_sha256 && it.dest_exists) {          // resumed: copy already verified earlier
        results.push({ item_id: it.item_id, sha256: it.verified_sha256 });
        verifiedPaths.push(it.dest_path);
        continue;
      }
      if (Date.now() - started > deadlineMs) throw retryable('This transfer is large; continuing where it left off.');

      const src = await downloadBytes(admin, bucket, it.source_path);
      if (!src) throw permanent(`"${it.filename}" is no longer available from the sender.`);
      if (src.byteLength > TRANSFER_LIMIT_BYTES) throw permanent(TOO_LARGE_MESSAGE);
      if (src.byteLength !== Number(it.size)) throw permanent(`"${it.filename}" changed after it was sent.`);
      const srcHash = await sha256Hex(src);
      if (it.content_hash && it.content_hash !== srcHash) {
        throw permanent(`Integrity check failed: the sender's stored copy of "${it.filename}" does not match its recorded SHA-256 checksum.`);
      }

      let copyExisted = false;
      const { error: copyError } = await admin.storage.from(bucket).copy(it.source_path, it.dest_path);
      if (copyError) {
        if (/exist|duplicate/i.test(copyError.message || '') || String(copyError.statusCode) === '409') copyExisted = true;
        else throw retryable(`Could not copy "${it.filename}" (${copyError.message || 'storage error'}).`);
      }
      if (!copyExisted) createdThisRun.push(it.dest_path);

      let dst = await downloadBytes(admin, bucket, it.dest_path);
      let dstHash = dst ? await sha256Hex(dst) : null;
      if (dstHash !== srcHash && copyExisted) {
        // A stale object from an earlier attempt: replace it once.
        await admin.storage.from(bucket).remove([it.dest_path]);
        const { error: again } = await admin.storage.from(bucket).copy(it.source_path, it.dest_path);
        if (again) throw retryable(`Could not copy "${it.filename}" (${again.message || 'storage error'}).`);
        createdThisRun.push(it.dest_path);
        dst = await downloadBytes(admin, bucket, it.dest_path);
        dstHash = dst ? await sha256Hex(dst) : null;
      }
      if (dstHash !== srcHash) throw retryable(`SHA-256 verification failed for the copy of "${it.filename}".`);

      await rpc(admin, 'svc_record_item_copy', { p_transfer_id: transferId, p_user_id: userId, p_lease_token: lease, p_item_id: it.item_id, p_sha256: dstHash });
      const k = createdThisRun.indexOf(it.dest_path); if (k >= 0) createdThisRun.splice(k, 1);
      verifiedPaths.push(it.dest_path);
      results.push({ item_id: it.item_id, sha256: dstHash });
      log(`copied ${it.filename} (${src.byteLength} bytes, ${dstHash.slice(0, 12)}…)`);
    }

    const { data: done, error: completeError } = await admin.rpc('svc_complete_transfer_accept', {
      p_transfer_id: transferId, p_user_id: userId, p_lease_token: lease, p_results: results });
    if (completeError) {
      const quota = /quota/i.test(completeError.message);
      throw retryable(quota ? 'Not enough storage space to accept these files.' : `Could not register the files: ${completeError.message}`);
    }
    if (done?.status === 'accepted' || done?.status === 'already_accepted') {
      return { status: 'accepted', folder_id: done.folder_id, document_ids: done.document_ids || [] };
    }
    throw retryable('The acceptance took too long and was released. Please try again.');
  } catch (e) {
    const err = e instanceof TransferError ? e : retryable(e?.message || 'Unexpected error');
    // Retryable: keep verified copies (resumable), remove only unverified ones.
    // Permanent: remove everything this transfer copied.
    const toRemove = err.retryable ? [...createdThisRun] : [...new Set([...createdThisRun, ...verifiedPaths])];
    let leftovers = [];
    if (toRemove.length) {
      const { error: rmError } = await admin.storage.from(bucket).remove(toRemove);
      if (rmError) leftovers = toRemove;
    }
    const { data: aborted } = await admin.rpc('svc_abort_transfer_accept', {
      p_transfer_id: transferId, p_user_id: userId, p_lease_token: lease, p_error: err.message,
      p_retryable: err.retryable, p_leftover_paths: leftovers });
    return { status: err.retryable ? 'retry' : 'failed', error: err.message, transfer_status: aborted?.status, resumable: err.retryable && verifiedPaths.length > 0 };
  }
}

// HTTP handler shared by the Deno entry point and the local test gateway.
// `admin` is null when no service key was found; the function then answers with a clear
// "misconfigured" status instead of failing to boot (which the browser only sees as a CORS error).
export function createTransferAcceptHandler({ admin, bucket = 'vault-documents', log = () => {}, keySource = null }) {
  return async req => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
    if (req.method !== 'POST') return json({ status: 'method_not_allowed' }, 405);
    if (!admin) return json({ status: 'misconfigured', reason: 'no_service_key', error: 'The transfer service has no service key. Check the function secrets (SUPABASE_SECRET_KEYS or SUPABASE_SERVICE_ROLE_KEY).' }, 500);
    const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!jwt || !jwt.startsWith('eyJ')) return json({ status: 'unauthorized', error: 'Sign in again to accept transfers.' }, 401);
    let body;
    try { body = await req.json(); } catch { return json({ status: 'bad_request' }, 400); }
    let user = null;
    try {
      const { data, error } = await admin.auth.getUser(jwt);
      if (error && isKeyProblem(error)) {
        log('service key refused by Auth', error.message);
        return json({ status: 'misconfigured', reason: 'service_key_rejected', error: 'The transfer service\'s secret key was refused. If you disabled the legacy API keys, make sure the project has a secret key (Settings → API Keys).' }, 500);
      }
      user = data?.user;
    } catch (e) {
      log('auth lookup failed', e);
      return json({ status: 'retry', error: 'The sign-in service could not be reached. Try again.' }, 503);
    }
    if (!user?.id) return json({ status: 'unauthorized', error: 'Your session has expired. Sign in again.' }, 401);

    if (body?.action === 'health') {
      // Checks the whole path a real acceptance uses (service key → database function), changing nothing.
      const { data, error } = await admin.rpc('svc_begin_transfer_accept', { p_transfer_id: crypto.randomUUID(), p_user_id: user.id });
      if (error) return json({ status: 'misconfigured', reason: isKeyProblem(error) ? 'service_key_rejected' : 'database', error: error.message }, 500);
      return json({ status: data?.status === 'not_found' ? 'ready' : 'unexpected', key_source: keySource }, 200);
    }
    const transferId = body?.transfer_id;
    if (typeof transferId !== 'string' || !UUID_RE.test(transferId)) return json({ status: 'bad_request' }, 400);
    try {
      const out = await acceptTransfer({ admin, userId: user.id, transferId, bucket, log });
      return json(out, 200);
    } catch (e) {
      log('transfer-accept error', e);
      return json({ status: 'retry', error: 'The transfer service is temporarily unavailable. Please try again.' }, 503);
    }
  };
}
