-- =====================================================================================
-- LockLeaf 3.0 · 006 platform core
-- Run after the original SQL setup and migrations 002–005. Additive and safe to re-run.
-- Adds: configuration, storage-path hardening, unified storage usage, cleanup queue,
-- rate limiting, notifications, protected security events, tags, collections,
-- metadata, advanced search, storage analytics, duplicate detection, copy registration
-- and user-controlled activity clearing.
-- =====================================================================================

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------- configuration
create table if not exists public.lockleaf_config (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
insert into public.lockleaf_config (key, value) values
  ('quota_bytes', '524288000'),
  ('max_file_bytes', '26214400'),
  ('transfer_max_file_bytes', '26214400'),
  ('transfer_max_files', '20'),
  ('transfer_expiry_days', '7'),
  ('transfer_gmail_only', 'true'),
  ('max_versions_per_document', '20')
on conflict (key) do nothing;
alter table public.lockleaf_config enable row level security;
drop policy if exists "config readable" on public.lockleaf_config;
create policy "config readable" on public.lockleaf_config for select to authenticated using (true);
revoke all on public.lockleaf_config from anon, authenticated;
grant select on public.lockleaf_config to authenticated;

create or replace function public.lockleaf_cfg_int(p_key text, p_default bigint)
returns bigint language sql stable security definer set search_path = public as $$
  select coalesce((select (value #>> '{}')::bigint from public.lockleaf_config where key = p_key), p_default)
$$;
create or replace function public.lockleaf_cfg_bool(p_key text, p_default boolean)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select (value #>> '{}')::boolean from public.lockleaf_config where key = p_key), p_default)
$$;

create or replace function public.lockleaf_uid()
returns uuid language plpgsql stable set search_path = public as $$
declare v uuid := auth.uid();
begin
  if v is null then raise exception 'Authentication required' using hint = 'LL_AUTH'; end if;
  return v;
end $$;

-- ---------------------------------------------------------------- file categories (mirrors js/files.js)
create or replace function public.lockleaf_category_of(p_ext text)
returns text language sql immutable as $$
  select case
    when p_ext = any (array['pdf','doc','docx','txt','rtf','odt']) then 'document'
    when p_ext = any (array['xls','xlsx','csv','ods']) then 'spreadsheet'
    when p_ext = any (array['ppt','pptx','ppsx','odp']) then 'presentation'
    when p_ext = any (array['png','jpg','jpeg','webp','gif','svg']) then 'image'
    when p_ext = any (array['zip','rar','7z']) then 'archive'
    when p_ext = any (array['mp3','wav','aac','ogg','m4a']) then 'audio'
    when p_ext = any (array['mp4','webm','mov','mkv']) then 'video'
    when p_ext = any (array['json','xml','html','css','js','py','java','sql','md','log','ts','c','cpp','cs','go','rs','php','rb','sh','yml','yaml','toml','ini','tex']) then 'code'
    else null end
$$;

-- ---------------------------------------------------------------- request context (IP / user agent)
create or replace function public.lockleaf_request_ip()
returns text language plpgsql stable as $$
declare h jsonb;
begin
  h := nullif(current_setting('request.headers', true), '')::jsonb;
  return left(nullif(btrim(coalesce(split_part(h ->> 'x-forwarded-for', ',', 1), h ->> 'cf-connecting-ip', h ->> 'x-real-ip', '')), ''), 64);
exception when others then return null;
end $$;
create or replace function public.lockleaf_request_ua()
returns text language plpgsql stable as $$
declare h jsonb;
begin
  h := nullif(current_setting('request.headers', true), '')::jsonb;
  return left(nullif(h ->> 'user-agent', ''), 300);
exception when others then return null;
end $$;

-- ---------------------------------------------------------------- protected security events
create table if not exists public.security_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  event_type text not null check (length(event_type) between 1 and 60),
  ip text,
  user_agent text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists security_events_user_created_idx on public.security_events (user_id, created_at desc);
create index if not exists security_events_user_type_idx on public.security_events (user_id, event_type, created_at desc);
alter table public.security_events enable row level security;
drop policy if exists "own security events" on public.security_events;
create policy "own security events" on public.security_events for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.security_events from anon, authenticated;
grant select on public.security_events to authenticated;

create or replace function public.lockleaf_security_event(p_user uuid, p_type text, p_details jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into public.security_events (user_id, event_type, ip, user_agent, details)
  values (p_user, p_type, public.lockleaf_request_ip(), public.lockleaf_request_ua(), coalesce(p_details, '{}'::jsonb));
end $$;

-- Client-observable events only (logins, vault unlock attempts...). Users can only write their own.
create or replace function public.record_security_event(p_type text, p_details jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid();
begin
  if p_type not in ('login', 'logout', 'password_changed', 'password_reset_requested', 'vault_created', 'vault_unlocked',
                    'vault_unlock_failed', 'vault_locked', 'vault_passphrase_changed', 'sessions_revoked_others') then
    raise exception 'Unsupported security event' using hint = 'LL_BAD_EVENT';
  end if;
  if p_details is not null and length(p_details::text) > 2000 then p_details := '{}'::jsonb; end if;
  perform public.lockleaf_security_event(uid, p_type, coalesce(p_details, '{}'::jsonb));
end $$;

-- ---------------------------------------------------------------- rate limiting
create table if not exists public.rate_limit_hits (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  bucket text not null,
  created_at timestamptz not null default now()
);
create index if not exists rate_limit_hits_lookup_idx on public.rate_limit_hits (user_id, bucket, created_at desc);
alter table public.rate_limit_hits enable row level security;
revoke all on public.rate_limit_hits from anon, authenticated;

-- Returns true and records a hit when the caller is under the limit; false when the limit is reached.
create or replace function public.lockleaf_rate_check(p_user uuid, p_bucket text, p_max int, p_window interval)
returns boolean language plpgsql security definer set search_path = public as $$
declare n int;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user::text || ':' || p_bucket, 7));
  delete from public.rate_limit_hits where user_id = p_user and bucket = p_bucket and created_at < now() - interval '2 days';
  select count(*) into n from public.rate_limit_hits where user_id = p_user and bucket = p_bucket and created_at > now() - p_window;
  if n >= p_max then return false; end if;
  insert into public.rate_limit_hits (user_id, bucket) values (p_user, p_bucket);
  return true;
end $$;

-- ---------------------------------------------------------------- notifications (the single in-app notification system)
create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (length(kind) between 1 and 40),
  title text not null check (length(title) between 1 and 200),
  body text check (body is null or length(body) <= 1000),
  link jsonb not null default '{}'::jsonb,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists notifications_user_created_idx on public.notifications (user_id, created_at desc);
create index if not exists notifications_unread_idx on public.notifications (user_id) where read_at is null;
alter table public.notifications enable row level security;
drop policy if exists "own notifications read" on public.notifications;
drop policy if exists "own notifications update" on public.notifications;
drop policy if exists "own notifications delete" on public.notifications;
create policy "own notifications read" on public.notifications for select to authenticated using (user_id = (select auth.uid()));
create policy "own notifications update" on public.notifications for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own notifications delete" on public.notifications for delete to authenticated using (user_id = (select auth.uid()));
revoke all on public.notifications from anon, authenticated;
grant select, delete on public.notifications to authenticated;
grant update (read_at) on public.notifications to authenticated;

create or replace function public.lockleaf_notify(p_user uuid, p_kind text, p_title text, p_body text, p_link jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into public.notifications (user_id, kind, title, body, link)
  values (p_user, p_kind, left(p_title, 200), left(p_body, 1000), coalesce(p_link, '{}'::jsonb));
end $$;

create or replace function public.mark_notifications_read(p_ids uuid[] default null)
returns integer language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); n int;
begin
  update public.notifications set read_at = now()
   where user_id = uid and read_at is null and (p_ids is null or id = any (p_ids));
  get diagnostics n = row_count;
  return n;
end $$;

do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table public.notifications;
    exception when duplicate_object then null;
    end;
  end if;
exception when others then raise notice 'Realtime publication not updated: %', sqlerrm;
end $$;

-- ---------------------------------------------------------------- document metadata columns
alter table public.documents
  add column if not exists description text,
  add column if not exists doc_category text,
  add column if not exists content_hash text,
  add column if not exists integrity_status text,
  add column if not exists integrity_checked_at timestamptz,
  add column if not exists classification jsonb,
  add column if not exists text_status text,
  add column if not exists page_count integer,
  add column if not exists content_updated_at timestamptz;
update public.documents set content_updated_at = created_at where content_updated_at is null;
alter table public.documents alter column content_updated_at set default now();

do $$ begin
  alter table public.documents add constraint documents_description_len check (description is null or length(description) <= 2000);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.documents add constraint documents_content_hash_fmt check (content_hash is null or content_hash ~ '^[0-9a-f]{64}$');
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.documents add constraint documents_integrity_status_chk check (integrity_status is null or integrity_status in ('verified', 'mismatch', 'unverified'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.documents add constraint documents_doc_category_chk check (doc_category is null or doc_category in
    ('education', 'finance', 'personal', 'career', 'legal', 'business', 'invoices', 'reports', 'certificates', 'other'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.documents add constraint documents_text_status_chk check (text_status is null or text_status in ('indexed', 'empty', 'unsupported', 'failed'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.documents add constraint documents_classification_obj check (classification is null or jsonb_typeof(classification) = 'object');
exception when duplicate_object then null; end $$;

create index if not exists documents_user_hash_idx on public.documents (user_id, content_hash) where content_hash is not null and deleted_at is null;
create index if not exists documents_user_doc_category_idx on public.documents (user_id, doc_category) where deleted_at is null;
create index if not exists documents_user_size_idx on public.documents (user_id, file_size desc) where deleted_at is null;
create index if not exists documents_user_created_idx on public.documents (user_id, created_at desc) where deleted_at is null;

alter table public.profiles add column if not exists preferences jsonb not null default '{}'::jsonb;
do $$ begin
  alter table public.profiles add constraint profiles_preferences_obj check (jsonb_typeof(preferences) = 'object' and length(preferences::text) <= 4000);
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------- unified storage usage
-- Counts live + recycle-bin documents, stored versions, encrypted vault items and bytes
-- reserved by transfers that are being accepted. Tables added by later migrations are optional.
create or replace function public.lockleaf_usage_breakdown(p_user uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare live bigint := 0; trash bigint := 0; versions bigint := 0; vault bigint := 0; reserved bigint := 0;
begin
  -- Browsers may only ask about their own account.
  if auth.role() = 'authenticated' and p_user is distinct from auth.uid() then
    raise exception 'Not allowed' using hint = 'LL_FORBIDDEN';
  end if;
  select coalesce(sum(file_size) filter (where deleted_at is null), 0), coalesce(sum(file_size) filter (where deleted_at is not null), 0)
    into live, trash from public.documents where user_id = p_user;
  select coalesce(sum(file_size), 0) into versions from public.document_versions where user_id = p_user;
  if to_regclass('public.vault_items') is not null then
    execute 'select coalesce(sum(size_enc), 0) from public.vault_items where user_id = $1' into vault using p_user;
  end if;
  if to_regclass('public.file_transfers') is not null then
    execute 'select coalesce(sum(reserved_bytes), 0) from public.file_transfers where recipient_id = $1 and status = ''accepting''' into reserved using p_user;
  end if;
  return jsonb_build_object('live', live, 'trash', trash, 'versions', versions, 'vault', vault, 'reserved', reserved,
                            'total', live + trash + versions + vault + reserved,
                            'quota', public.lockleaf_cfg_int('quota_bytes', 524288000));
end $$;

create or replace function public.lockleaf_usage(p_user uuid)
returns bigint language sql stable security definer set search_path = public as $$
  select (public.lockleaf_usage_breakdown(p_user) ->> 'total')::bigint
$$;

create or replace function public.storage_used()
returns bigint language sql stable security definer set search_path = public as $$
  select public.lockleaf_usage(auth.uid())
$$;
revoke execute on function public.storage_used() from public, anon;
grant execute on function public.storage_used() to authenticated;

-- ---------------------------------------------------------------- hardened documents guard
-- * storage_path must live under the owner's prefix and point to an existing object
-- * file_size is taken from the stored object, not from the browser
-- * clients cannot change user_id, storage_path or file_size (only trusted functions can)
-- * per-file limit and per-user quota (serialized per user) are enforced server-side
-- SECURITY INVOKER on purpose: current_user tells us whether a browser (authenticated)
-- or a trusted SECURITY DEFINER function (postgres) is making the change.
create or replace function public.documents_guard()
returns trigger language plpgsql security invoker set search_path = public as $$
declare
  ext text;
  used bigint;
  actual bigint;
  found_obj boolean;
  restricted boolean := current_user in ('authenticated', 'anon');
  quota bigint := public.lockleaf_cfg_int('quota_bytes', 524288000);
  max_file bigint := public.lockleaf_cfg_int('max_file_bytes', 26214400);
  check_object boolean := false;
begin
  if tg_op = 'UPDATE' and restricted and (new.user_id is distinct from old.user_id
      or new.storage_path is distinct from old.storage_path or new.file_size is distinct from old.file_size) then
    raise exception 'File storage details cannot be changed directly' using hint = 'LL_READONLY';
  end if;

  if split_part(new.storage_path, '/', 1) is distinct from new.user_id::text
     or coalesce(split_part(new.storage_path, '/', 2), '') = 'vault'
     or new.storage_path like '%..%' then
    raise exception 'invalid storage path' using hint = 'LL_PATH';
  end if;

  check_object := tg_op = 'INSERT' or new.storage_path is distinct from old.storage_path;
  if check_object then
    select true, (o.metadata ->> 'size')::bigint into found_obj, actual
      from storage.objects o where o.bucket_id = 'vault-documents' and o.name = new.storage_path;
    if not coalesce(found_obj, false) then
      raise exception 'storage object not found' using hint = 'LL_NO_OBJECT';
    end if;
    if actual is not null then new.file_size := actual; end if;
  end if;

  ext := lower(substring(coalesce(new.original_filename, new.name) from '\.([A-Za-z0-9]{1,10})$'));
  if ext is null or not (ext = any (public.allowed_extensions())) then
    raise exception 'file type not allowed' using hint = 'LL_TYPE';
  end if;
  new.file_extension := ext;
  new.category := coalesce(public.lockleaf_category_of(ext), new.category);

  if new.file_size is null or new.file_size <= 0 or new.file_size > max_file then
    raise exception 'file too large' using hint = 'LL_TOO_LARGE';
  end if;

  if tg_op = 'INSERT' or new.file_size > old.file_size or new.user_id is distinct from old.user_id then
    perform pg_advisory_xact_lock(hashtextextended(new.user_id::text, 0));
    used := public.lockleaf_usage(new.user_id);
    if tg_op = 'UPDATE' and new.user_id = old.user_id then used := used - old.file_size; end if;
    if used + new.file_size > quota then
      raise exception 'storage quota exceeded' using hint = 'LL_QUOTA';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists documents_guard_trg on public.documents;
create trigger documents_guard_trg
before insert or update of user_id, file_size, original_filename, name, storage_path
on public.documents for each row execute function public.documents_guard();

-- Objects are immutable once written: the app never overwrites them, so remove the update policy.
drop policy if exists "vault update" on storage.objects;

-- ---------------------------------------------------------------- audit trail (extends 005)
create or replace function public.lockleaf_audit_document_change()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  event_name text;
  file_label text;
  owner_id uuid;
  doc_id uuid;
  extra jsonb := '{}'::jsonb;
  override text := nullif(current_setting('lockleaf.audit_action', true), '');
begin
  begin extra := coalesce(nullif(current_setting('lockleaf.audit_details', true), '')::jsonb, '{}'::jsonb);
  exception when others then extra := '{}'::jsonb; end;
  if tg_op = 'INSERT' then
    event_name := coalesce(override, 'upload'); file_label := new.name; owner_id := new.user_id; doc_id := new.id;
  elsif tg_op = 'DELETE' then
    event_name := 'purge'; file_label := old.name; owner_id := old.user_id; doc_id := old.id;
  else
    if old.deleted_at is null and new.deleted_at is not null then event_name := 'delete';
    elsif old.deleted_at is not null and new.deleted_at is null then event_name := 'restore';
    elsif old.storage_path is distinct from new.storage_path then event_name := coalesce(override, 'version_added');
    elsif old.name is distinct from new.name then event_name := 'rename'; extra := extra || jsonb_build_object('from', old.name);
    elsif old.folder_id is distinct from new.folder_id then event_name := 'move';
    else return new;
    end if;
    file_label := new.name; owner_id := new.user_id; doc_id := new.id;
  end if;
  insert into public.audit_logs (user_id, document_id, action, details)
  values (owner_id, doc_id, event_name, jsonb_build_object('name', file_label) || extra);
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

drop trigger if exists lockleaf_audit_documents_update on public.documents;
create trigger lockleaf_audit_documents_update
  after update of name, folder_id, deleted_at, storage_path on public.documents
  for each row execute function public.lockleaf_audit_document_change();

-- ---------------------------------------------------------------- storage cleanup queue
-- Rows are deleted first (database is the source of truth); object paths are queued and
-- removed through the Storage API by the owner's client or a scheduled job.
create table if not exists public.storage_cleanup_queue (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  bucket_id text not null default 'vault-documents',
  object_path text not null,
  reason text,
  attempts int not null default 0,
  created_at timestamptz not null default now(),
  unique (bucket_id, object_path)
);
create index if not exists storage_cleanup_queue_user_idx on public.storage_cleanup_queue (user_id, created_at);
alter table public.storage_cleanup_queue enable row level security;
drop policy if exists "own cleanup read" on public.storage_cleanup_queue;
create policy "own cleanup read" on public.storage_cleanup_queue for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.storage_cleanup_queue from anon, authenticated;
grant select on public.storage_cleanup_queue to authenticated;

create or replace function public.lockleaf_path_in_use(p_path text)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare used boolean := false;
begin
  if exists (select 1 from public.documents where storage_path = p_path) then return true; end if;
  if exists (select 1 from public.document_versions where storage_path = p_path) then return true; end if;
  if to_regclass('public.vault_items') is not null then
    execute 'select exists (select 1 from public.vault_items where storage_path = $1)' into used using p_path;
    if used then return true; end if;
  end if;
  if to_regclass('public.file_transfer_items') is not null then
    execute 'select exists (select 1 from public.file_transfer_items i join public.file_transfers t on t.id = i.transfer_id
              where t.status = ''accepting'' and t.recipient_id::text || ''/transfers/'' || i.dest_object_id::text || ''.'' || coalesce(i.file_extension, '''') = $1)'
      into used using p_path;
    if used then return true; end if;
  end if;
  return false;
end $$;

create or replace function public.lockleaf_enqueue_cleanup(p_user uuid, p_path text, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_path is null or p_path = '' then return; end if;
  if nullif(current_setting('lockleaf.keep_path', true), '') = p_path then return; end if;
  insert into public.storage_cleanup_queue (user_id, object_path, reason) values (p_user, p_path, p_reason)
  on conflict (bucket_id, object_path) do nothing;
end $$;

create or replace function public.lockleaf_document_cleanup_trg()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform public.lockleaf_enqueue_cleanup(old.user_id, old.storage_path, 'document_deleted');
  perform public.lockleaf_enqueue_cleanup(old.user_id, v.storage_path, 'document_deleted')
     from public.document_versions v where v.document_id = old.id;
  return old;
end $$;
drop trigger if exists lockleaf_documents_cleanup on public.documents;
create trigger lockleaf_documents_cleanup before delete on public.documents
  for each row execute function public.lockleaf_document_cleanup_trg();

create or replace function public.lockleaf_version_cleanup_trg()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.documents d where d.storage_path = old.storage_path) then return old; end if;
  perform public.lockleaf_enqueue_cleanup(old.user_id, old.storage_path, 'version_deleted');
  return old;
end $$;
drop trigger if exists lockleaf_versions_cleanup on public.document_versions;
create trigger lockleaf_versions_cleanup before delete on public.document_versions
  for each row execute function public.lockleaf_version_cleanup_trg();

-- Returns the caller's queued paths that are no longer referenced anywhere (safe to remove).
create or replace function public.claim_storage_cleanup(p_limit int default 100)
returns setof text language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); r record;
begin
  for r in select q.id, q.object_path from public.storage_cleanup_queue q
            where q.user_id = uid order by q.created_at limit least(greatest(coalesce(p_limit, 100), 1), 500) loop
    if public.lockleaf_path_in_use(r.object_path) then
      delete from public.storage_cleanup_queue where id = r.id;   -- still referenced: never remove it
    elsif split_part(r.object_path, '/', 1) = uid::text then
      update public.storage_cleanup_queue set attempts = attempts + 1 where id = r.id;
      return next r.object_path;
    end if;
  end loop;
end $$;

create or replace function public.ack_storage_cleanup(p_paths text[])
returns integer language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); n int;
begin
  delete from public.storage_cleanup_queue where user_id = uid and object_path = any (coalesce(p_paths, '{}'));
  get diagnostics n = row_count;
  return n;
end $$;

-- Permanently delete documents that are already in the recycle bin. Returns object paths to remove.
create or replace function public.purge_documents(p_ids uuid[])
returns setof text language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); paths text[];
begin
  if p_ids is null or cardinality(p_ids) = 0 then return; end if;
  if cardinality(p_ids) > 1000 then raise exception 'Too many files in one request' using hint = 'LL_LIMIT'; end if;
  perform 1 from public.documents d where d.user_id = uid and d.id = any (p_ids) and d.deleted_at is not null for update;
  select array_agg(distinct p) into paths from (
    select d.storage_path as p from public.documents d where d.user_id = uid and d.id = any (p_ids) and d.deleted_at is not null
    union all
    select v.storage_path from public.document_versions v join public.documents d on d.id = v.document_id
     where d.user_id = uid and d.id = any (p_ids) and d.deleted_at is not null) s;
  delete from public.documents d where d.user_id = uid and d.id = any (p_ids) and d.deleted_at is not null;
  return query select unnest(coalesce(paths, '{}'));
end $$;

-- ---------------------------------------------------------------- activity clearing (file activity only)
create or replace function public.clear_activity(p_ids uuid[] default null)
returns integer language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); n int;
begin
  if p_ids is not null and cardinality(p_ids) > 500 then raise exception 'Too many items' using hint = 'LL_LIMIT'; end if;
  delete from public.audit_logs where user_id = uid and (p_ids is null or id = any (p_ids));
  get diagnostics n = row_count;
  if n > 0 then
    perform public.lockleaf_security_event(uid, 'activity_cleared',
      jsonb_build_object('count', n, 'scope', case when p_ids is null then 'all' else 'selected' end));
  end if;
  return n;
end $$;

-- ---------------------------------------------------------------- account deletion requests (was a toast only)
create table if not exists public.account_deletion_requests (
  user_id uuid primary key references auth.users(id) on delete cascade,
  reason text check (reason is null or length(reason) <= 500),
  status text not null default 'pending' check (status in ('pending', 'cancelled', 'completed')),
  requested_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.account_deletion_requests enable row level security;
drop policy if exists "own deletion request" on public.account_deletion_requests;
create policy "own deletion request" on public.account_deletion_requests for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.account_deletion_requests from anon, authenticated;
grant select on public.account_deletion_requests to authenticated;

create or replace function public.request_account_deletion(p_reason text default null, p_cancel boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); r public.account_deletion_requests;
begin
  if p_cancel then
    update public.account_deletion_requests set status = 'cancelled', updated_at = now() where user_id = uid and status = 'pending' returning * into r;
    if found then perform public.lockleaf_security_event(uid, 'account_deletion_cancelled', '{}'); end if;
  else
    insert into public.account_deletion_requests (user_id, reason) values (uid, left(nullif(btrim(p_reason), ''), 500))
    on conflict (user_id) do update set status = 'pending', reason = excluded.reason, requested_at = now(), updated_at = now()
    returning * into r;
    perform public.lockleaf_security_event(uid, 'account_deletion_requested', '{}');
  end if;
  return to_jsonb(r);
end $$;

-- ---------------------------------------------------------------- tags
create table if not exists public.tags (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 40),
  color text not null default '#16866A' check (color ~ '^#[0-9A-Fa-f]{6}$'),
  created_at timestamptz not null default now()
);
create unique index if not exists tags_user_name_key on public.tags (user_id, lower(btrim(name)));
create table if not exists public.document_tags (
  document_id uuid not null references public.documents(id) on delete cascade,
  tag_id uuid not null references public.tags(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (document_id, tag_id)
);
create index if not exists document_tags_tag_idx on public.document_tags (tag_id);
create index if not exists document_tags_user_idx on public.document_tags (user_id);
alter table public.tags enable row level security;
alter table public.document_tags enable row level security;
drop policy if exists "own tags" on public.tags;
create policy "own tags" on public.tags for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
drop policy if exists "own document tags" on public.document_tags;
create policy "own document tags" on public.document_tags for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid())
    and exists (select 1 from public.documents d where d.id = document_id and d.user_id = (select auth.uid()))
    and exists (select 1 from public.tags t where t.id = tag_id and t.user_id = (select auth.uid())));
revoke all on public.tags, public.document_tags from anon, authenticated;
grant select, insert, update, delete on public.tags to authenticated;
grant select, insert, delete on public.document_tags to authenticated;

-- ---------------------------------------------------------------- collections (manual + rule-based)
create table if not exists public.collections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 80),
  description text check (description is null or length(description) <= 500),
  color text not null default '#16866A' check (color ~ '^#[0-9A-Fa-f]{6}$'),
  icon text not null default 'layers' check (icon ~ '^[a-z0-9-]{1,40}$'),
  kind text not null default 'manual' check (kind in ('manual', 'smart')),
  rules jsonb not null default '{}'::jsonb check (jsonb_typeof(rules) = 'object' and length(rules::text) <= 4000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists collections_user_name_key on public.collections (user_id, lower(btrim(name)));
create table if not exists public.collection_items (
  collection_id uuid not null references public.collections(id) on delete cascade,
  document_id uuid not null references public.documents(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  added_at timestamptz not null default now(),
  primary key (collection_id, document_id)
);
create index if not exists collection_items_doc_idx on public.collection_items (document_id);
create index if not exists collection_items_user_idx on public.collection_items (user_id);
alter table public.collections enable row level security;
alter table public.collection_items enable row level security;
drop policy if exists "own collections" on public.collections;
create policy "own collections" on public.collections for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
drop policy if exists "own collection items" on public.collection_items;
create policy "own collection items" on public.collection_items for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid())
    and exists (select 1 from public.documents d where d.id = document_id and d.user_id = (select auth.uid()))
    and exists (select 1 from public.collections c where c.id = collection_id and c.user_id = (select auth.uid())));
revoke all on public.collections, public.collection_items from anon, authenticated;
grant select, insert, update, delete on public.collections to authenticated;
grant select, insert, delete on public.collection_items to authenticated;

-- Rule format: {"match":"all"|"any","categories":[...],"extensions":[...],"doc_categories":[...],"tags":[uuid...],
--               "uploaded_within_days":n,"uploaded_after":"YYYY-MM-DD","uploaded_before":"YYYY-MM-DD",
--               "min_size":bytes,"max_size":bytes,"name_contains":"text"}
create or replace function public.lockleaf_validate_rules()
returns trigger language plpgsql as $$
declare k text; r jsonb := new.rules;
begin
  new.updated_at := now();
  for k in select jsonb_object_keys(r) loop
    if k not in ('match', 'categories', 'extensions', 'doc_categories', 'tags', 'uploaded_within_days', 'uploaded_after',
                 'uploaded_before', 'min_size', 'max_size', 'name_contains') then
      raise exception 'Unknown collection rule: %', k using hint = 'LL_RULE';
    end if;
  end loop;
  if r ? 'match' and r ->> 'match' not in ('all', 'any') then raise exception 'Rule match must be all or any' using hint = 'LL_RULE'; end if;
  foreach k in array array['categories', 'extensions', 'doc_categories', 'tags'] loop
    if r ? k and (jsonb_typeof(r -> k) <> 'array' or jsonb_array_length(r -> k) > 50) then
      raise exception 'Rule % must be a list', k using hint = 'LL_RULE';
    end if;
  end loop;
  if r ? 'tags' and exists (select 1 from jsonb_array_elements_text(r -> 'tags') t
                             where t !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
    raise exception 'Invalid tag in rule' using hint = 'LL_RULE';
  end if;
  foreach k in array array['uploaded_within_days', 'min_size', 'max_size'] loop
    if r ? k and (jsonb_typeof(r -> k) <> 'number' or (r ->> k)::numeric < 0 or (r ->> k)::numeric > 1e12) then
      raise exception 'Rule % must be a positive number', k using hint = 'LL_RULE';
    end if;
  end loop;
  foreach k in array array['uploaded_after', 'uploaded_before'] loop
    if r ? k and (r ->> k) !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'Rule % must be a date', k using hint = 'LL_RULE'; end if;
  end loop;
  if r ? 'name_contains' and (jsonb_typeof(r -> 'name_contains') <> 'string' or length(r ->> 'name_contains') > 80) then
    raise exception 'Rule name_contains must be short text' using hint = 'LL_RULE';
  end if;
  if new.kind = 'smart' and (select count(*) from jsonb_object_keys(r) x where x <> 'match') = 0 then
    raise exception 'A smart collection needs at least one rule' using hint = 'LL_RULE';
  end if;
  return new;
end $$;
drop trigger if exists collections_validate on public.collections;
create trigger collections_validate before insert or update on public.collections
  for each row execute function public.lockleaf_validate_rules();

create or replace function public.lockleaf_rule_match(d public.documents, r jsonb)
returns boolean language plpgsql stable set search_path = public as $$
declare conds boolean[] := '{}';
begin
  if jsonb_typeof(r -> 'categories') = 'array' and jsonb_array_length(r -> 'categories') > 0 then
    conds := conds || coalesce(coalesce(d.category, 'other') in (select jsonb_array_elements_text(r -> 'categories')), false); end if;
  if jsonb_typeof(r -> 'extensions') = 'array' and jsonb_array_length(r -> 'extensions') > 0 then
    conds := conds || coalesce(lower(d.file_extension) in (select lower(jsonb_array_elements_text(r -> 'extensions'))), false); end if;
  if jsonb_typeof(r -> 'doc_categories') = 'array' and jsonb_array_length(r -> 'doc_categories') > 0 then
    conds := conds || coalesce(d.doc_category in (select jsonb_array_elements_text(r -> 'doc_categories')), false); end if;
  if jsonb_typeof(r -> 'tags') = 'array' and jsonb_array_length(r -> 'tags') > 0 then
    conds := conds || exists (select 1 from public.document_tags dt where dt.document_id = d.id
                                and dt.tag_id::text in (select jsonb_array_elements_text(r -> 'tags'))); end if;
  if r ? 'uploaded_within_days' then conds := conds || (d.created_at >= now() - make_interval(days => (r ->> 'uploaded_within_days')::int)); end if;
  if r ? 'uploaded_after' then conds := conds || (d.created_at >= (r ->> 'uploaded_after')::date); end if;
  if r ? 'uploaded_before' then conds := conds || (d.created_at < (r ->> 'uploaded_before')::date + 1); end if;
  if r ? 'min_size' then conds := conds || (d.file_size >= (r ->> 'min_size')::numeric); end if;
  if r ? 'max_size' then conds := conds || (d.file_size <= (r ->> 'max_size')::numeric); end if;
  if coalesce(r ->> 'name_contains', '') <> '' then
    conds := conds || (strpos(lower(d.name), lower(r ->> 'name_contains')) > 0); end if;
  if cardinality(conds) = 0 then return false; end if;
  if coalesce(r ->> 'match', 'all') = 'any' then return true = any (conds); end if;
  return not (false = any (conds));
end $$;

create or replace function public.collection_documents(p_collection_id uuid)
returns setof public.documents language plpgsql stable security invoker set search_path = public as $$
declare c public.collections;
begin
  select * into c from public.collections where id = p_collection_id;
  if not found then return; end if;
  return query select d.* from public.documents d
   where d.deleted_at is null
     and (exists (select 1 from public.collection_items ci where ci.collection_id = c.id and ci.document_id = d.id)
          or (c.kind = 'smart' and public.lockleaf_rule_match(d, c.rules)));
end $$;

create or replace function public.collection_summaries()
returns table (id uuid, name text, description text, color text, icon text, kind text, rules jsonb,
               created_at timestamptz, updated_at timestamptz, item_count bigint, total_bytes bigint)
language sql stable security invoker set search_path = public as $$
  select c.id, c.name, c.description, c.color, c.icon, c.kind, c.rules, c.created_at, c.updated_at,
         count(d.id), coalesce(sum(d.file_size), 0)::bigint
    from public.collections c
    left join lateral public.collection_documents(c.id) d on true
   group by c.id
   order by lower(c.name)
$$;

-- ---------------------------------------------------------------- advanced search
create or replace function public.search_documents(
  p_query text default null, p_categories text[] default null, p_extensions text[] default null,
  p_doc_categories text[] default null, p_tag_ids uuid[] default null, p_tag_mode text default 'all',
  p_folder_id uuid default null, p_include_subfolders boolean default true, p_collection_id uuid default null,
  p_min_size bigint default null, p_max_size bigint default null,
  p_uploaded_from timestamptz default null, p_uploaded_to timestamptz default null,
  p_accessed_from timestamptz default null, p_accessed_to timestamptz default null,
  p_favourites_only boolean default false, p_in_trash boolean default false)
returns setof public.documents language plpgsql stable security invoker set search_path = public as $$
declare
  words text[];
  folder_ids uuid[];
begin
  words := array(select w from unnest(regexp_split_to_array(lower(coalesce(btrim(p_query), '')), '\s+')) w where w <> '' limit 8);
  if p_folder_id is not null then
    if p_include_subfolders then
      with recursive tree as (
        select f.id from public.folders f where f.id = p_folder_id
        union all select f.id from public.folders f join tree on f.parent_id = tree.id)
      select array_agg(id) into folder_ids from tree;
    else folder_ids := array[p_folder_id];
    end if;
  end if;
  return query
  select d.* from public.documents d
   where (case when p_in_trash then d.deleted_at is not null else d.deleted_at is null end)
     and (cardinality(words) = 0 or not exists (
            select 1 from unnest(words) w
             where strpos(lower(d.name), w) = 0 and strpos(lower(coalesce(d.description, '')), w) = 0
               and strpos(lower(coalesce(d.original_filename, '')), w) = 0))
     and (p_categories is null or cardinality(p_categories) = 0 or coalesce(d.category, 'other') = any (p_categories))
     and (p_extensions is null or cardinality(p_extensions) = 0 or lower(d.file_extension) = any (p_extensions))
     and (p_doc_categories is null or cardinality(p_doc_categories) = 0 or d.doc_category = any (p_doc_categories))
     and (p_tag_ids is null or cardinality(p_tag_ids) = 0 or (
            case when p_tag_mode = 'any'
              then exists (select 1 from public.document_tags dt where dt.document_id = d.id and dt.tag_id = any (p_tag_ids))
              else (select count(distinct dt.tag_id) from public.document_tags dt where dt.document_id = d.id and dt.tag_id = any (p_tag_ids)) = cardinality(p_tag_ids)
            end))
     and (folder_ids is null or d.folder_id = any (folder_ids))
     and (p_collection_id is null or d.id in (select cd.id from public.collection_documents(p_collection_id) cd))
     and (p_min_size is null or d.file_size >= p_min_size)
     and (p_max_size is null or d.file_size <= p_max_size)
     and (p_uploaded_from is null or d.created_at >= p_uploaded_from)
     and (p_uploaded_to is null or d.created_at < p_uploaded_to)
     and (p_accessed_from is null or d.last_accessed_at >= p_accessed_from)
     and (p_accessed_to is null or d.last_accessed_at < p_accessed_to)
     and (not p_favourites_only or exists (select 1 from public.favorites f where f.document_id = d.id));
end $$;

-- ---------------------------------------------------------------- storage analytics (real data only)
create or replace function public.storage_analytics()
returns jsonb language plpgsql stable security invoker set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); out jsonb;
begin
  select jsonb_build_object(
    'usage', public.lockleaf_usage_breakdown(uid),
    'file_count', (select count(*) from public.documents where deleted_at is null),
    'trash_count', (select count(*) from public.documents where deleted_at is not null),
    'folder_count', (select count(*) from public.folders where deleted_at is null),
    'by_category', coalesce((select jsonb_agg(jsonb_build_object('category', c, 'bytes', b, 'count', n) order by b desc)
        from (select coalesce(category, 'other') c, sum(file_size)::bigint b, count(*) n from public.documents where deleted_at is null group by 1) s), '[]'::jsonb),
    'by_extension', coalesce((select jsonb_agg(jsonb_build_object('ext', e, 'bytes', b, 'count', n) order by n desc, b desc)
        from (select coalesce(file_extension, '?') e, sum(file_size)::bigint b, count(*) n from public.documents where deleted_at is null group by 1 order by 3 desc, 2 desc limit 20) s), '[]'::jsonb),
    'largest', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'file_size', file_size, 'category', category, 'file_extension', file_extension) order by file_size desc)
        from (select id, name, file_size, category, file_extension from public.documents where deleted_at is null order by file_size desc limit 8) s), '[]'::jsonb),
    'recent', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'file_size', file_size, 'category', category, 'file_extension', file_extension, 'created_at', created_at) order by created_at desc)
        from (select id, name, file_size, category, file_extension, created_at from public.documents where deleted_at is null order by created_at desc limit 8) s), '[]'::jsonb),
    'monthly_uploads', coalesce((select jsonb_agg(jsonb_build_object('month', to_char(m, 'YYYY-MM'), 'bytes', coalesce(b, 0), 'count', coalesce(n, 0)) order by m)
        from generate_series(date_trunc('month', now()) - interval '11 months', date_trunc('month', now()), interval '1 month') m
        left join (select date_trunc('month', created_at) mm, sum(file_size)::bigint b, count(*) n from public.documents
                    where created_at >= date_trunc('month', now()) - interval '11 months' group by 1) s on s.mm = m), '[]'::jsonb),
    'missing_checksums', (select count(*) from public.documents where deleted_at is null and content_hash is null)
  ) into out;
  return out;
end $$;

-- ---------------------------------------------------------------- duplicate detection (SHA-256)
create or replace function public.duplicate_groups()
returns jsonb language sql stable security invoker set search_path = public as $$
  select jsonb_build_object(
    'groups', coalesce((select jsonb_agg(g order by (g ->> 'recoverable')::bigint desc) from (
       select jsonb_build_object('hash', content_hash, 'count', count(*), 'size', max(file_size),
              'recoverable', (count(*) - 1) * max(file_size),
              'files', jsonb_agg(jsonb_build_object('id', id, 'name', name, 'file_extension', file_extension, 'file_size', file_size,
                         'folder_id', folder_id, 'created_at', created_at, 'last_accessed_at', last_accessed_at) order by created_at)) g
         from public.documents where deleted_at is null and content_hash is not null
        group by content_hash having count(*) > 1) s), '[]'::jsonb),
    'missing_checksums', (select count(*) from public.documents where deleted_at is null and content_hash is null))
$$;

-- ---------------------------------------------------------------- copy registration (object already copied by Storage API)
create or replace function public.register_document_copy(p_source_id uuid, p_new_id uuid, p_new_path text, p_folder_id uuid default null)
returns uuid language plpgsql security invoker set search_path = public as $$
declare src public.documents; uid uuid := public.lockleaf_uid(); base text; stem text; tail text; candidate text; i int := 1;
begin
  select * into src from public.documents where id = p_source_id and deleted_at is null;
  if not found then raise exception 'Source file not found' using hint = 'LL_NOT_FOUND'; end if;
  base := src.name;
  stem := case when position('.' in base) > 1 then regexp_replace(base, '\.[^.]*$', '') else base end;
  tail := case when position('.' in base) > 1 then substring(base from '\.[^.]*$') else '' end;
  candidate := base;
  while exists (select 1 from public.documents d where d.deleted_at is null and d.name = candidate
                  and d.folder_id is not distinct from p_folder_id) loop
    i := i + 1;
    candidate := stem || case when i = 2 then ' (copy)' else ' (copy ' || (i - 1) || ')' end || tail;
  end loop;
  perform set_config('lockleaf.audit_action', 'copy', true);
  perform set_config('lockleaf.audit_details', jsonb_build_object('source', src.name)::text, true);
  insert into public.documents (id, user_id, folder_id, name, original_filename, storage_path, file_type, file_extension,
                                category, file_size, description, doc_category, content_hash, classification)
  values (p_new_id, uid, p_folder_id, left(candidate, 200), src.original_filename, p_new_path, src.file_type, src.file_extension,
          src.category, src.file_size, src.description, src.doc_category, src.content_hash, src.classification);
  perform set_config('lockleaf.audit_action', '', true);
  perform set_config('lockleaf.audit_details', '', true);
  insert into public.document_tags (document_id, tag_id, user_id)
    select p_new_id, tag_id, uid from public.document_tags where document_id = p_source_id
  on conflict do nothing;
  return p_new_id;
end $$;

-- ---------------------------------------------------------------- function privileges
-- Internal helpers are not part of the API.
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname like 'lockleaf\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
  end loop;
end $$;
do $$ declare f text; begin
  foreach f in array array['record_security_event(text,jsonb)', 'mark_notifications_read(uuid[])', 'claim_storage_cleanup(integer)',
    'ack_storage_cleanup(text[])', 'purge_documents(uuid[])', 'clear_activity(uuid[])', 'request_account_deletion(text,boolean)',
    'collection_documents(uuid)', 'collection_summaries()',
    'search_documents(text,text[],text[],text[],uuid[],text,uuid,boolean,uuid,bigint,bigint,timestamptz,timestamptz,timestamptz,timestamptz,boolean,boolean)',
    'storage_analytics()', 'duplicate_groups()', 'register_document_copy(uuid,uuid,text,uuid)', 'storage_used()'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
-- Helpers used by SECURITY INVOKER code paths (documents guard, analytics, collections) stay executable.
grant execute on function public.lockleaf_uid() to authenticated;
grant execute on function public.lockleaf_cfg_int(text, bigint) to authenticated;
grant execute on function public.lockleaf_cfg_bool(text, boolean) to authenticated;
grant execute on function public.lockleaf_category_of(text) to authenticated;
grant execute on function public.lockleaf_usage(uuid) to authenticated;
grant execute on function public.lockleaf_usage_breakdown(uuid) to authenticated;
grant execute on function public.lockleaf_rule_match(public.documents, jsonb) to authenticated;
revoke all on function public.documents_guard() from public, anon, authenticated;
revoke all on function public.lockleaf_validate_rules() from public, anon, authenticated;

-- Ask PostgREST to pick up the new tables and functions straight away.
notify pgrst, 'reload schema';
