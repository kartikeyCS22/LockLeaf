// Single-file version of the Edge Function for pasting into the Supabase dashboard editor.
// Generated from supabase/functions/ — prefer `supabase functions deploy` when you can.
// supabase/functions/transfer-accept/index.ts
import { createClient } from "npm:@supabase/supabase-js@2";

// supabase/functions/_shared/transfer-accept-core.js
var TRANSFER_LIMIT_BYTES = 26214400;
var TOO_LARGE_MESSAGE = "File exceeds the 25 MB transfer limit. Please select a smaller file.";
var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};
var json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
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
async function acceptTransfer({ admin: admin2, userId, transferId, bucket = "vault-documents", deadlineMs = 11e4, log = () => {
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
      log(`copied ${it.filename} (${src.byteLength} bytes, ${dstHash.slice(0, 12)}\u2026)`);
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
function createTransferAcceptHandler({ admin: admin2, bucket = "vault-documents", log = () => {
} }) {
  return async (req) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
    if (req.method !== "POST") return json({ status: "method_not_allowed" }, 405);
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!jwt) return json({ status: "unauthorized", error: "Sign in again to accept transfers." }, 401);
    const { data, error } = await admin2.auth.getUser(jwt);
    const user = data?.user;
    if (error || !user?.id) return json({ status: "unauthorized", error: "Your session has expired. Sign in again." }, 401);
    let body;
    try {
      body = await req.json();
    } catch {
      return json({ status: "bad_request" }, 400);
    }
    const transferId = body?.transfer_id;
    if (typeof transferId !== "string" || !UUID_RE.test(transferId)) return json({ status: "bad_request" }, 400);
    try {
      const out = await acceptTransfer({ admin: admin2, userId: user.id, transferId, bucket, log });
      return json(out, 200);
    } catch (e) {
      log("transfer-accept error", e);
      return json({ status: "retry", error: "The transfer service is temporarily unavailable. Please try again." }, 503);
    }
  };
}

// supabase/functions/transfer-accept/index.ts
var url = Deno.env.get("SUPABASE_URL");
var serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SECRET_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be available to this function.");
var admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
Deno.serve(createTransferAcceptHandler({ admin, bucket: "vault-documents", log: (...a) => console.log("[transfer-accept]", ...a) }));
