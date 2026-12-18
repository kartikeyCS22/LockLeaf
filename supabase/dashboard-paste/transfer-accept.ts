// Single-file version of the Edge Function for pasting into the Supabase dashboard editor.
// Generated from supabase/functions/ — prefer `supabase functions deploy transfer-accept --no-verify-jwt` when you can.
// After pasting, open the function's Details and turn "Verify JWT" OFF (it checks the caller itself).
// supabase/functions/transfer-accept/index.ts
import { createClient } from "npm:@supabase/supabase-js@2";

// supabase/functions/_shared/transfer-accept-core.js
var TRANSFER_LIMIT_BYTES = 26214400;
var TOO_LARGE_MESSAGE = "File exceeds the 25 MB transfer limit. Please select a smaller file.";
var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-region",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400"
};
var json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" } });
function resolveServiceKey(getEnv) {
  const raw = getEnv("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const keys = JSON.parse(raw);
      const key = typeof keys === "string" ? keys : keys?.default || Object.values(keys || {}).find((v) => typeof v === "string" && v);
      if (key) return { key, source: "SUPABASE_SECRET_KEYS" };
    } catch {
    }
  }
  for (const name of ["SUPABASE_SERVICE_ROLE_KEY", "LOCKLEAF_SERVICE_KEY"]) {
    const key = getEnv(name);
    if (key) return { key, source: name };
  }
  return null;
}
var isKeyProblem = (err) => /api ?key|apikey|legacy|secret key|service.?role|no api key/i.test(`${err?.message || ""} ${err?.code || ""}`) && !/jwt|token|session/i.test(err?.code || "");
var TransferError = class extends Error {
  constructor(message, retryable2) {
    super(message);
    this.retryable = retryable2;
  }
};
var retryable = (m) => new TransferError(m, true);
var permanent = (m) => new TransferError(m, false);
async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
async function rpc(admin2, fn, args) {
  const { data, error } = await admin2.rpc(fn, args);
  if (error) throw retryable(`Database error (${fn}): ${error.message}`);
  return data;
}
async function downloadBytes(admin2, bucket, path) {
  const { data, error } = await admin2.storage.from(bucket).download(path);
  if (error || !data) return null;
  return new Uint8Array(await data.arrayBuffer());
}
async function acceptTransfer({ admin: admin2, userId, transferId, bucket = "vault-documents", deadlineMs = 11e4, log: log2 = () => {
} }) {
  const started = Date.now();
  const begin = await rpc(admin2, "svc_begin_transfer_accept", { p_transfer_id: transferId, p_user_id: userId });
  if (begin?.status === "already_accepted") return { status: "accepted", already: true };
  if (begin?.status !== "ok") return begin || { status: "error" };
  const lease = begin.lease_token;
  const items = begin.items || [];
  const createdThisRun = [];
  const verifiedPaths = [];
  const results = [];
  try {
    for (const it of items) {
      if (it.verified_sha256 && it.dest_exists) {
        results.push({ item_id: it.item_id, sha256: it.verified_sha256 });
        verifiedPaths.push(it.dest_path);
        continue;
      }
      if (Date.now() - started > deadlineMs) throw retryable("This transfer is large; continuing where it left off.");
      const src = await downloadBytes(admin2, bucket, it.source_path);
      if (!src) throw permanent(`"${it.filename}" is no longer available from the sender.`);
      if (src.byteLength > TRANSFER_LIMIT_BYTES) throw permanent(TOO_LARGE_MESSAGE);
      if (src.byteLength !== Number(it.size)) throw permanent(`"${it.filename}" changed after it was sent.`);
      const srcHash = await sha256Hex(src);
      if (it.content_hash && it.content_hash !== srcHash) {
        throw permanent(`Integrity check failed: the sender's stored copy of "${it.filename}" does not match its recorded SHA-256 checksum.`);
      }
      let copyExisted = false;
      const { error: copyError } = await admin2.storage.from(bucket).copy(it.source_path, it.dest_path);
      if (copyError) {
        if (/exist|duplicate/i.test(copyError.message || "") || String(copyError.statusCode) === "409") copyExisted = true;
        else throw retryable(`Could not copy "${it.filename}" (${copyError.message || "storage error"}).`);
      }
      if (!copyExisted) createdThisRun.push(it.dest_path);
      let dst = await downloadBytes(admin2, bucket, it.dest_path);
      let dstHash = dst ? await sha256Hex(dst) : null;
      if (dstHash !== srcHash && copyExisted) {
        await admin2.storage.from(bucket).remove([it.dest_path]);
        const { error: again } = await admin2.storage.from(bucket).copy(it.source_path, it.dest_path);
        if (again) throw retryable(`Could not copy "${it.filename}" (${again.message || "storage error"}).`);
        createdThisRun.push(it.dest_path);
        dst = await downloadBytes(admin2, bucket, it.dest_path);
        dstHash = dst ? await sha256Hex(dst) : null;
      }
      if (dstHash !== srcHash) throw retryable(`SHA-256 verification failed for the copy of "${it.filename}".`);
      await rpc(admin2, "svc_record_item_copy", { p_transfer_id: transferId, p_user_id: userId, p_lease_token: lease, p_item_id: it.item_id, p_sha256: dstHash });
      const k = createdThisRun.indexOf(it.dest_path);
      if (k >= 0) createdThisRun.splice(k, 1);
      verifiedPaths.push(it.dest_path);
      results.push({ item_id: it.item_id, sha256: dstHash });
      log2(`copied ${it.filename} (${src.byteLength} bytes, ${dstHash.slice(0, 12)}\u2026)`);
    }
    const { data: done, error: completeError } = await admin2.rpc("svc_complete_transfer_accept", {
      p_transfer_id: transferId,
      p_user_id: userId,
      p_lease_token: lease,
      p_results: results
    });
    if (completeError) {
      const quota = /quota/i.test(completeError.message);
      throw retryable(quota ? "Not enough storage space to accept these files." : `Could not register the files: ${completeError.message}`);
    }
    if (done?.status === "accepted" || done?.status === "already_accepted") {
      return { status: "accepted", folder_id: done.folder_id, document_ids: done.document_ids || [] };
    }
    throw retryable("The acceptance took too long and was released. Please try again.");
  } catch (e) {
    const err = e instanceof TransferError ? e : retryable(e?.message || "Unexpected error");
    const toRemove = err.retryable ? [...createdThisRun] : [.../* @__PURE__ */ new Set([...createdThisRun, ...verifiedPaths])];
    let leftovers = [];
    if (toRemove.length) {
      const { error: rmError } = await admin2.storage.from(bucket).remove(toRemove);
      if (rmError) leftovers = toRemove;
    }
    const { data: aborted } = await admin2.rpc("svc_abort_transfer_accept", {
      p_transfer_id: transferId,
      p_user_id: userId,
      p_lease_token: lease,
      p_error: err.message,
      p_retryable: err.retryable,
      p_leftover_paths: leftovers
    });
    return { status: err.retryable ? "retry" : "failed", error: err.message, transfer_status: aborted?.status, resumable: err.retryable && verifiedPaths.length > 0 };
  }
}
function createTransferAcceptHandler({ admin: admin2, bucket = "vault-documents", log: log2 = () => {
}, keySource = null }) {
  return async (req) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
    if (req.method !== "POST") return json({ status: "method_not_allowed" }, 405);
    if (!admin2) return json({ status: "misconfigured", reason: "no_service_key", error: "The transfer service has no service key. Check the function secrets (SUPABASE_SECRET_KEYS or SUPABASE_SERVICE_ROLE_KEY)." }, 500);
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!jwt || !jwt.startsWith("eyJ")) return json({ status: "unauthorized", error: "Sign in again to accept transfers." }, 401);
    let body;
    try {
      body = await req.json();
    } catch {
      return json({ status: "bad_request" }, 400);
    }
    let user = null;
    try {
      const { data, error } = await admin2.auth.getUser(jwt);
      if (error && isKeyProblem(error)) {
        log2("service key refused by Auth", error.message);
        return json({ status: "misconfigured", reason: "service_key_rejected", error: "The transfer service's secret key was refused. If you disabled the legacy API keys, make sure the project has a secret key (Settings \u2192 API Keys)." }, 500);
      }
      user = data?.user;
    } catch (e) {
      log2("auth lookup failed", e);
      return json({ status: "retry", error: "The sign-in service could not be reached. Try again." }, 503);
    }
    if (!user?.id) return json({ status: "unauthorized", error: "Your session has expired. Sign in again." }, 401);
    if (body?.action === "health") {
      const { data, error } = await admin2.rpc("svc_begin_transfer_accept", { p_transfer_id: crypto.randomUUID(), p_user_id: user.id });
      if (error) return json({ status: "misconfigured", reason: isKeyProblem(error) ? "service_key_rejected" : "database", error: error.message }, 500);
      return json({ status: data?.status === "not_found" ? "ready" : "unexpected", key_source: keySource }, 200);
    }
    const transferId = body?.transfer_id;
    if (typeof transferId !== "string" || !UUID_RE.test(transferId)) return json({ status: "bad_request" }, 400);
    try {
      const out = await acceptTransfer({ admin: admin2, userId: user.id, transferId, bucket, log: log2 });
      return json(out, 200);
    } catch (e) {
      log2("transfer-accept error", e);
      return json({ status: "retry", error: "The transfer service is temporarily unavailable. Please try again." }, 503);
    }
  };
}

// supabase/functions/transfer-accept/index.ts
var log = (...a) => console.log("[transfer-accept]", ...a);
var url = Deno.env.get("SUPABASE_URL");
var found = resolveServiceKey((name) => Deno.env.get(name));
if (!url || !found) log('No SUPABASE_URL or service key available; every request will answer "misconfigured".');
var admin = url && found ? createClient(url, found.key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }) : null;
Deno.serve(createTransferAcceptHandler({ admin, bucket: "vault-documents", log, keySource: found?.source ?? null }));
