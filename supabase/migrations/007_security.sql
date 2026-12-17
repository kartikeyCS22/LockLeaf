-- =====================================================================================
-- LockLeaf 3.0 · 007 security
-- Run after 006. Additive and safe to re-run.
-- Adds: active-session listing and revocation, security overview with reliably detectable
-- alerts, end-to-end encrypted Private Vault (keys never reach the server), and secure
-- share links (hashed tokens, optional bcrypt password, expiry, download permission,
-- download limit, revocation, access log). Public access is resolved only by the
-- share-access Edge Function using the service role.
-- =====================================================================================

-- ---------------------------------------------------------------- sessions
create or replace function public.lockleaf_session_active()
returns boolean language plpgsql stable security definer set search_path = public as $$
declare sid text := auth.jwt() ->> 'session_id'; ok boolean;
begin
  if sid is null or sid = '' then return true; end if;
  begin
    execute 'select exists (select 1 from auth.sessions where id = $1::uuid)' into ok using sid;
    return ok;
  exception when insufficient_privilege or undefined_table or invalid_text_representation then
    return true;   -- cannot check on this project: fall back to JWT validity
  end;
end $$;

create or replace function public.lockleaf_assert_session()
returns uuid language plpgsql stable security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid();
begin
  if not public.lockleaf_session_active() then
    raise exception 'This session has been signed out. Please sign in again.' using hint = 'LL_SESSION';
  end if;
  return uid;
end $$;

create or replace function public.list_my_sessions()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); cur text := auth.jwt() ->> 'session_id'; rows jsonb;
begin
  begin
    execute $q$
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', j ->> 'id', 'created_at', j ->> 'created_at',
               'last_active_at', coalesce(j ->> 'refreshed_at', j ->> 'updated_at', j ->> 'created_at'),
               'user_agent', j ->> 'user_agent', 'ip', j ->> 'ip', 'aal', j ->> 'aal', 'not_after', j ->> 'not_after',
               'current', (j ->> 'id') = $2) order by (j ->> 'created_at') desc), '[]'::jsonb)
        from (select to_jsonb(s) j from auth.sessions s where s.user_id = $1) t $q$
      into rows using uid, cur;
  exception when insufficient_privilege or undefined_table then
    return jsonb_build_object('available', false, 'current_session_id', cur, 'sessions', '[]'::jsonb);
  end;
  return jsonb_build_object('available', true, 'current_session_id', cur, 'sessions', rows);
end $$;

create or replace function public.revoke_my_session(p_session_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_assert_session(); cur text := auth.jwt() ->> 'session_id'; n int;
begin
  if p_session_id::text = cur then
    raise exception 'Use Log out to end the session you are using now.' using hint = 'LL_CURRENT_SESSION';
  end if;
  begin
    execute 'delete from auth.sessions where id = $1 and user_id = $2' using p_session_id, uid;
    get diagnostics n = row_count;
  exception when insufficient_privilege or undefined_table then
    return jsonb_build_object('status', 'unavailable');
  end;
  if n = 0 then return jsonb_build_object('status', 'not_found'); end if;
  perform public.lockleaf_security_event(uid, 'session_revoked', jsonb_build_object('session_id', p_session_id));
  return jsonb_build_object('status', 'revoked');
end $$;

-- ---------------------------------------------------------------- private vault (client-side encryption)
-- The browser derives a key from the vault passphrase (PBKDF2-SHA256) and uses it to wrap a random
-- AES-256-GCM master key. Each file is encrypted with its own random key. The server stores only
-- ciphertext, wrapped keys, salts and IVs. Losing the passphrase means the vault cannot be opened.
create table if not exists public.vault_keys (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  kdf text not null default 'PBKDF2-SHA256' check (kdf = 'PBKDF2-SHA256'),
  iterations int not null check (iterations between 100000 and 5000000),
  salt text not null check (length(salt) between 16 and 200),
  wrapped_key text not null check (length(wrapped_key) between 40 and 400),
  wrap_iv text not null check (length(wrap_iv) between 12 and 40),
  key_version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.vault_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  storage_path text not null unique,
  size_enc bigint not null default 0,
  enc_meta text not null check (length(enc_meta) between 16 and 8000),
  meta_iv text not null check (length(meta_iv) between 12 and 40),
  file_iv text not null check (length(file_iv) between 12 and 40),
  wrapped_file_key text not null check (length(wrapped_file_key) between 40 and 400),
  file_key_iv text not null check (length(file_key_iv) between 12 and 40),
  created_at timestamptz not null default now()
);
create index if not exists vault_items_user_idx on public.vault_items (user_id, created_at desc);
alter table public.vault_keys enable row level security;
alter table public.vault_items enable row level security;
drop policy if exists "own vault key" on public.vault_keys;
create policy "own vault key" on public.vault_keys for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
drop policy if exists "own vault items" on public.vault_items;
create policy "own vault items" on public.vault_items for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.vault_keys, public.vault_items from anon, authenticated;
grant select, insert, update on public.vault_keys to authenticated;
grant select, insert, delete on public.vault_items to authenticated;

create or replace function public.lockleaf_vault_key_guard()
returns trigger language plpgsql security invoker set search_path = public as $$
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' and new.user_id is distinct from old.user_id then raise exception 'Not allowed' using hint = 'LL_READONLY'; end if;
  return new;
end $$;
drop trigger if exists vault_keys_guard on public.vault_keys;
create trigger vault_keys_guard before insert or update on public.vault_keys
  for each row execute function public.lockleaf_vault_key_guard();

create or replace function public.lockleaf_vault_item_guard()
returns trigger language plpgsql security invoker set search_path = public as $$
declare actual bigint; found_obj boolean; used bigint;
begin
  if new.storage_path !~ ('^' || new.user_id::text || '/vault/[0-9a-f-]{36}\.enc$') then
    raise exception 'invalid vault path' using hint = 'LL_PATH';
  end if;
  if not exists (select 1 from public.vault_keys k where k.user_id = new.user_id) then
    raise exception 'Set up the vault first' using hint = 'LL_VAULT';
  end if;
  select true, (o.metadata ->> 'size')::bigint into found_obj, actual
    from storage.objects o where o.bucket_id = 'vault-documents' and o.name = new.storage_path;
  if not coalesce(found_obj, false) then raise exception 'storage object not found' using hint = 'LL_NO_OBJECT'; end if;
  new.size_enc := coalesce(actual, new.size_enc);
  if new.size_enc <= 0 or new.size_enc > public.lockleaf_cfg_int('max_file_bytes', 26214400) then
    raise exception 'file too large' using hint = 'LL_TOO_LARGE';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.user_id::text, 0));
  used := public.lockleaf_usage(new.user_id);
  if used + new.size_enc > public.lockleaf_cfg_int('quota_bytes', 524288000) then
    raise exception 'storage quota exceeded' using hint = 'LL_QUOTA';
  end if;
  return new;
end $$;
drop trigger if exists vault_items_guard on public.vault_items;
create trigger vault_items_guard before insert on public.vault_items
  for each row execute function public.lockleaf_vault_item_guard();

create or replace function public.lockleaf_vault_item_cleanup_trg()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform public.lockleaf_enqueue_cleanup(old.user_id, old.storage_path, 'vault_item_deleted');
  return old;
end $$;
drop trigger if exists vault_items_cleanup on public.vault_items;
create trigger vault_items_cleanup before delete on public.vault_items
  for each row execute function public.lockleaf_vault_item_cleanup_trg();

-- Storage insert policy: regular files keep the extension allowlist (and may not use the reserved
-- vault/ and transfers/ folders); vault objects must be <uid>/vault/<uuid>.enc.
drop policy if exists "vault insert" on storage.objects;
create policy "vault insert" on storage.objects for insert to authenticated with check (
  bucket_id = 'vault-documents'
  and (storage.foldername(name))[1] = auth.uid()::text
  and (
    (coalesce((storage.foldername(name))[2], '') not in ('vault', 'transfers')
      and lower(name) ~ '\.(pdf|doc|docx|txt|rtf|odt|xls|xlsx|csv|ods|ppt|pptx|ppsx|odp|png|jpg|jpeg|webp|gif|svg|zip|rar|7z|mp3|wav|aac|ogg|m4a|mp4|webm|mov|mkv|json|xml|html|css|js|py|java|sql|md|log|ts|c|cpp|cs|go|rs|php|rb|sh|yml|yaml|toml|ini|tex)$')
    or name ~ ('^' || auth.uid()::text || '/vault/[0-9a-f-]{36}\.enc$')
  ));

-- ---------------------------------------------------------------- secure share links
alter table public.share_links
  add column if not exists allow_download boolean not null default true,
  add column if not exists max_downloads integer,
  add column if not exists download_count integer not null default 0,
  add column if not exists view_count integer not null default 0,
  add column if not exists last_accessed_at timestamptz,
  add column if not exists label text;
-- Lets the browser show "password protected" without ever reading the hash.
alter table public.share_links add column if not exists has_password boolean generated always as (password_hash is not null) stored;
do $$ begin
  alter table public.share_links add constraint share_links_max_downloads_chk check (max_downloads is null or max_downloads between 1 and 10000);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.share_links add constraint share_links_label_len check (label is null or length(label) <= 80);
exception when duplicate_object then null; end $$;
create index if not exists share_links_user_created_idx on public.share_links (user_id, created_at desc);
create index if not exists share_links_document_idx on public.share_links (document_id);

create table if not exists public.share_access_logs (
  id uuid primary key default gen_random_uuid(),
  link_id uuid not null references public.share_links(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  outcome text not null check (outcome in ('viewed', 'opened', 'downloaded', 'password_required', 'bad_password',
                                           'expired', 'revoked', 'locked', 'download_blocked', 'limit_reached')),
  ip text,
  user_agent text,
  accessed_at timestamptz not null default now()
);
create index if not exists share_access_logs_link_idx on public.share_access_logs (link_id, accessed_at desc);
create index if not exists share_access_logs_owner_idx on public.share_access_logs (owner_id, accessed_at desc);
alter table public.share_access_logs enable row level security;
drop policy if exists "own share access logs" on public.share_access_logs;
create policy "own share access logs" on public.share_access_logs for select to authenticated using (owner_id = (select auth.uid()));
revoke all on public.share_access_logs from anon, authenticated;
grant select on public.share_access_logs to authenticated;

-- share_links rows are written only by the functions below. Never expose hashes to the browser.
revoke all on public.share_links from anon, authenticated;
grant select (id, user_id, document_id, expires_at, revoked_at, created_at, allow_download, max_downloads,
              download_count, view_count, last_accessed_at, label, has_password) on public.share_links to authenticated;
grant select (password_hash) on public.share_links to service_role;
create or replace function public.create_share_link(p_document_id uuid, p_expires_in_hours int default 72,
  p_password text default null, p_allow_download boolean default true, p_max_downloads int default null, p_label text default null)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare uid uuid := public.lockleaf_assert_session(); d public.documents; tok text; link public.share_links;
begin
  if not public.lockleaf_rate_check(uid, 'share_create', 30, interval '1 hour') then
    raise exception 'Too many share links created. Please wait a while and try again.' using hint = 'LL_RATE';
  end if;
  select * into d from public.documents where id = p_document_id and user_id = uid and deleted_at is null;
  if not found then raise exception 'File not found' using hint = 'LL_NOT_FOUND'; end if;
  if p_expires_in_hours is null or p_expires_in_hours < 1 or p_expires_in_hours > 720 then
    raise exception 'Choose an expiry between 1 hour and 30 days' using hint = 'LL_EXPIRY';
  end if;
  if p_password is not null and (length(p_password) < 6 or length(p_password) > 128) then
    raise exception 'Link passwords must be 6 to 128 characters' using hint = 'LL_PASSWORD';
  end if;
  if p_max_downloads is not null and (p_max_downloads < 1 or p_max_downloads > 10000) then
    raise exception 'Download limit must be between 1 and 10000' using hint = 'LL_LIMIT';
  end if;
  tok := translate(rtrim(encode(gen_random_bytes(24), 'base64'), '='), '+/', '-_');
  insert into public.share_links (user_id, document_id, token_hash, expires_at, password_hash, allow_download, max_downloads, label)
  values (uid, d.id, encode(sha256(convert_to(tok, 'UTF8')), 'hex'), now() + make_interval(hours => p_expires_in_hours),
          case when p_password is null then null else crypt(p_password, gen_salt('bf', 10)) end,
          coalesce(p_allow_download, true), p_max_downloads, left(nullif(btrim(p_label), ''), 80))
  returning * into link;
  perform public.lockleaf_security_event(uid, 'share_created',
    jsonb_build_object('link_id', link.id, 'name', d.name, 'expires_at', link.expires_at, 'password', p_password is not null));
  return jsonb_build_object('id', link.id, 'token', tok, 'expires_at', link.expires_at);
end $$;

create or replace function public.revoke_share_link(p_link_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_assert_session(); n int;
begin
  update public.share_links set revoked_at = now() where id = p_link_id and user_id = uid and revoked_at is null;
  get diagnostics n = row_count;
  if n = 0 then raise exception 'Share link not found or already revoked' using hint = 'LL_NOT_FOUND'; end if;
  perform public.lockleaf_security_event(uid, 'share_revoked', jsonb_build_object('link_id', p_link_id));
  return jsonb_build_object('status', 'revoked');
end $$;

-- Service role only: called by the share-access Edge Function for anonymous visitors.
create or replace function public.svc_resolve_share(p_token text, p_password text, p_action text, p_ip text, p_user_agent text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare l public.share_links; d public.documents; fails int; meta jsonb; v_outcome text;
begin
  if p_token is null or length(p_token) < 20 or length(p_token) > 100 or p_action not in ('meta', 'open', 'download') then
    return jsonb_build_object('status', 'not_found');
  end if;
  select * into l from public.share_links where token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex') for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;

  select * into d from public.documents where id = l.document_id and user_id = l.user_id and deleted_at is null;
  if not found then return jsonb_build_object('status', 'not_found'); end if;

  if l.revoked_at is not null then
    insert into public.share_access_logs (link_id, owner_id, outcome, ip, user_agent) values (l.id, l.user_id, 'revoked', left(p_ip, 64), left(p_user_agent, 300));
    return jsonb_build_object('status', 'revoked');
  end if;
  if l.expires_at <= now() then
    insert into public.share_access_logs (link_id, owner_id, outcome, ip, user_agent) values (l.id, l.user_id, 'expired', left(p_ip, 64), left(p_user_agent, 300));
    return jsonb_build_object('status', 'expired');
  end if;

  select count(*) into fails from public.share_access_logs
   where link_id = l.id and outcome = 'bad_password' and accessed_at > now() - interval '15 minutes';
  if fails >= 10 then
    insert into public.share_access_logs (link_id, owner_id, outcome, ip, user_agent) values (l.id, l.user_id, 'locked', left(p_ip, 64), left(p_user_agent, 300));
    return jsonb_build_object('status', 'locked');
  end if;

  if l.password_hash is not null then
    if p_password is null or p_password = '' then
      return jsonb_build_object('status', 'password_required', 'name', d.name);
    end if;
    if crypt(p_password, l.password_hash) <> l.password_hash then
      insert into public.share_access_logs (link_id, owner_id, outcome, ip, user_agent) values (l.id, l.user_id, 'bad_password', left(p_ip, 64), left(p_user_agent, 300));
      return jsonb_build_object('status', 'invalid_password');
    end if;
  end if;

  meta := jsonb_build_object('name', d.name, 'file_size', d.file_size, 'file_type', d.file_type, 'file_extension', d.file_extension,
                             'allow_download', l.allow_download and (l.max_downloads is null or l.download_count < l.max_downloads),
                             'expires_at', l.expires_at, 'label', l.label);
  if p_action = 'meta' then
    return jsonb_build_object('status', 'ok') || meta;
  end if;
  if p_action = 'download' then
    if not l.allow_download then v_outcome := 'download_blocked';
    elsif l.max_downloads is not null and l.download_count >= l.max_downloads then v_outcome := 'limit_reached';
    end if;
    if v_outcome is not null then
      insert into public.share_access_logs (link_id, owner_id, outcome, ip, user_agent) values (l.id, l.user_id, v_outcome, left(p_ip, 64), left(p_user_agent, 300));
      return jsonb_build_object('status', case when v_outcome = 'download_blocked' then 'download_not_allowed' else 'limit_reached' end);
    end if;
    update public.share_links set download_count = download_count + 1, last_accessed_at = now() where id = l.id;
    insert into public.share_access_logs (link_id, owner_id, outcome, ip, user_agent) values (l.id, l.user_id, 'downloaded', left(p_ip, 64), left(p_user_agent, 300));
  else
    update public.share_links set view_count = view_count + 1, last_accessed_at = now() where id = l.id;
    insert into public.share_access_logs (link_id, owner_id, outcome, ip, user_agent) values (l.id, l.user_id, 'opened', left(p_ip, 64), left(p_user_agent, 300));
  end if;
  return jsonb_build_object('status', 'ok', 'storage_path', d.storage_path) || meta;
end $$;

-- ---------------------------------------------------------------- security overview (real records only)
create or replace function public.security_overview()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); alerts jsonb := '[]'::jsonb; r record; n int;
begin
  -- New browser/device: a login whose user agent never appeared in an earlier login.
  for r in select e.created_at, e.ip, e.user_agent from public.security_events e
            where e.user_id = uid and e.event_type = 'login' and e.created_at > now() - interval '14 days' and e.user_agent is not null
              and exists (select 1 from public.security_events p where p.user_id = uid and p.event_type = 'login' and p.created_at < e.created_at)
              and not exists (select 1 from public.security_events p where p.user_id = uid and p.event_type = 'login'
                                and p.created_at < e.created_at and p.user_agent = e.user_agent)
            order by e.created_at desc limit 5 loop
    alerts := alerts || jsonb_build_object('kind', 'new_device', 'severity', 'info', 'at', r.created_at, 'ip', r.ip, 'user_agent', r.user_agent);
  end loop;
  select count(*) into n from public.security_events where user_id = uid and event_type = 'vault_unlock_failed' and created_at > now() - interval '24 hours';
  if n >= 3 then alerts := alerts || jsonb_build_object('kind', 'vault_failures', 'severity', 'warning', 'count', n); end if;
  select count(*) into n from public.security_events where user_id = uid and event_type = 'rate_limited' and created_at > now() - interval '7 days';
  if n > 0 then alerts := alerts || jsonb_build_object('kind', 'rate_limited', 'severity', 'info', 'count', n); end if;
  select count(*) into n from public.share_access_logs where owner_id = uid and outcome in ('bad_password', 'locked') and accessed_at > now() - interval '7 days';
  if n >= 5 then alerts := alerts || jsonb_build_object('kind', 'share_password_failures', 'severity', 'warning', 'count', n); end if;
  select count(distinct ip) into n from public.security_events where user_id = uid and event_type = 'login' and ip is not null and created_at > now() - interval '24 hours';
  if n >= 3 then alerts := alerts || jsonb_build_object('kind', 'many_locations', 'severity', 'warning', 'count', n); end if;

  return jsonb_build_object(
    'alerts', alerts,
    'events', coalesce((select jsonb_agg(to_jsonb(e) - 'user_id' order by e.created_at desc) from
                 (select * from public.security_events where user_id = uid order by created_at desc limit 40) e), '[]'::jsonb),
    'logins', coalesce((select jsonb_agg(to_jsonb(e) - 'user_id' order by e.created_at desc) from
                 (select * from public.security_events where user_id = uid and event_type = 'login' order by created_at desc limit 20) e), '[]'::jsonb),
    'vault_configured', exists (select 1 from public.vault_keys where user_id = uid),
    'active_share_links', (select count(*) from public.share_links where user_id = uid and revoked_at is null and expires_at > now()),
    'last_password_change', (select max(created_at) from public.security_events where user_id = uid and event_type = 'password_changed'));
end $$;

-- ---------------------------------------------------------------- privileges
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and (p.proname like 'lockleaf\_%' or p.proname like 'svc\_%') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
  end loop;
end $$;
grant execute on function public.lockleaf_uid() to authenticated;
grant execute on function public.lockleaf_cfg_int(text, bigint) to authenticated;
grant execute on function public.lockleaf_cfg_bool(text, boolean) to authenticated;
grant execute on function public.lockleaf_category_of(text) to authenticated;
grant execute on function public.lockleaf_usage(uuid) to authenticated;
grant execute on function public.lockleaf_usage_breakdown(uuid) to authenticated;
grant execute on function public.lockleaf_rule_match(public.documents, jsonb) to authenticated;
grant execute on function public.svc_resolve_share(text, text, text, text, text) to service_role;
do $$ declare f text; begin
  foreach f in array array['list_my_sessions()', 'revoke_my_session(uuid)', 'create_share_link(uuid,integer,text,boolean,integer,text)',
    'revoke_share_link(uuid)', 'security_overview()'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- Ask PostgREST to pick up the new tables and functions straight away.
notify pgrst, 'reload schema';
