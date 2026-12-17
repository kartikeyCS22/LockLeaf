// Single-file version of the Edge Function for pasting into the Supabase dashboard editor.
// Generated from supabase/functions/ — prefer `supabase functions deploy` when you can.
// supabase/functions/share-access/index.ts
import { createClient } from "npm:@supabase/supabase-js@2";

// supabase/functions/_shared/transfer-accept-core.js
var corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};
var json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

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
  if (error || !data) return { status: "error" };
  if (data.status !== "ok") return { status: data.status, name: data.status === "password_required" ? data.name : void 0 };
  const meta = Object.fromEntries(META_FIELDS.map((k) => [k, data[k]]));
  if (action === "meta") return { status: "ok", ...meta };
  const { data: signed, error: signError } = await admin2.storage.from(bucket).createSignedUrl(data.storage_path, SIGNED_URL_SECONDS, action === "download" ? { download: data.name } : void 0);
  if (signError || !signed?.signedUrl) return { status: "error" };
  return { status: "ok", ...meta, url: signed.signedUrl, url_expires_in: SIGNED_URL_SECONDS };
}
function createShareAccessHandler({ admin: admin2, bucket = "vault-documents" }) {
  return async (req) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
    if (req.method !== "POST") return json({ status: "method_not_allowed" }, 405);
    let body;
    try {
      body = await req.json();
    } catch {
      return json({ status: "bad_request" }, 400);
    }
    const out = await resolveShare({
      admin: admin2,
      bucket,
      token: body?.token,
      password: body?.password,
      action: body?.action || "meta",
      ip: clientIp(req),
      userAgent: req.headers.get("user-agent")
    });
    return json(out, out.status === "error" ? 500 : 200);
  };
}

// supabase/functions/share-access/index.ts
var url = Deno.env.get("SUPABASE_URL");
var serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SECRET_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be available to this function.");
var admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
Deno.serve(createShareAccessHandler({ admin, bucket: "vault-documents" }));
