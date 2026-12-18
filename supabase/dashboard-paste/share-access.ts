// Single-file version of the Edge Function for pasting into the Supabase dashboard editor.
// Generated from supabase/functions/ — prefer `supabase functions deploy share-access --no-verify-jwt` when you can.
// After pasting, open the function's Details and turn "Verify JWT" OFF (it checks the caller itself).
// supabase/functions/share-access/index.ts
import { createClient } from "npm:@supabase/supabase-js@2";

// supabase/functions/_shared/transfer-accept-core.js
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

// supabase/functions/_shared/share-access-core.js
var META_FIELDS = ["name", "file_size", "file_type", "file_extension", "allow_download", "expires_at", "label"];
var SIGNED_URL_SECONDS = 60;
function clientIp(req) {
  const h = req.headers;
  return (h.get("x-forwarded-for") || "").split(",")[0].trim() || h.get("cf-connecting-ip") || h.get("x-real-ip") || null;
}
async function resolveShare({ admin: admin2, token, password, action, ip, userAgent, bucket = "vault-documents" }) {
  if (!["meta", "open", "download"].includes(action)) return { status: "bad_request" };
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return { status: "not_found" };
  const { data, error } = await admin2.rpc("svc_resolve_share", {
    p_token: token,
    p_password: typeof password === "string" && password ? password.slice(0, 128) : null,
    p_action: action,
    p_ip: ip ? String(ip).slice(0, 64) : null,
    p_user_agent: userAgent ? String(userAgent).slice(0, 300) : null
  });
  if (error && isKeyProblem(error)) return { status: "misconfigured", reason: "service_key_rejected" };
  if (error || !data) return { status: "error" };
  if (data.status !== "ok") return { status: data.status, name: data.status === "password_required" ? data.name : void 0 };
  const meta = Object.fromEntries(META_FIELDS.map((k) => [k, data[k]]));
  if (action === "meta") return { status: "ok", ...meta };
  const { data: signed, error: signError } = await admin2.storage.from(bucket).createSignedUrl(data.storage_path, SIGNED_URL_SECONDS, action === "download" ? { download: data.name } : void 0);
  if (signError || !signed?.signedUrl) return { status: "error" };
  return { status: "ok", ...meta, url: signed.signedUrl, url_expires_in: SIGNED_URL_SECONDS };
}
function createShareAccessHandler({ admin: admin2, bucket = "vault-documents", keySource = null, log: log2 = () => {
} }) {
  return async (req) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
    if (req.method !== "POST") return json({ status: "method_not_allowed" }, 405);
    if (!admin2) return json({ status: "misconfigured", reason: "no_service_key" }, 500);
    let body;
    try {
      body = await req.json();
    } catch {
      return json({ status: "bad_request" }, 400);
    }
    if (body?.action === "health") {
      const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
      const { data, error } = await admin2.rpc("svc_resolve_share", { p_token: token, p_password: null, p_action: "meta", p_ip: null, p_user_agent: null });
      if (error) return json({ status: "misconfigured", reason: isKeyProblem(error) ? "service_key_rejected" : "database", error: error.message }, 500);
      return json({ status: data?.status === "not_found" ? "ready" : "unexpected", key_source: keySource }, 200);
    }
    let out;
    try {
      out = await resolveShare({
        admin: admin2,
        bucket,
        token: body?.token,
        password: body?.password,
        action: body?.action || "meta",
        ip: clientIp(req),
        userAgent: req.headers.get("user-agent")
      });
    } catch (e) {
      log2("share-access error", e);
      out = { status: "error" };
    }
    return json(out, out.status === "error" ? 500 : out.status === "misconfigured" ? 500 : 200);
  };
}

// supabase/functions/share-access/index.ts
var log = (...a) => console.log("[share-access]", ...a);
var url = Deno.env.get("SUPABASE_URL");
var found = resolveServiceKey((name) => Deno.env.get(name));
if (!url || !found) log('No SUPABASE_URL or service key available; every request will answer "misconfigured".');
var admin = url && found ? createClient(url, found.key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }) : null;
Deno.serve(createShareAccessHandler({ admin, bucket: "vault-documents", keySource: found?.source ?? null, log }));
