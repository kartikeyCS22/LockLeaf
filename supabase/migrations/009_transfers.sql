-- =====================================================================================
-- LockLeaf 3.0 · 009 account-to-account file transfers
-- Run after 008. Additive and safe to re-run.
--
-- Lifecycle: pending → accepting (lease held by the transfer-accept Edge Function) → accepted
--            pending → rejected | cancelled | expired | failed
-- * Recipients are resolved server-side from a Gmail address (auth.users, confirmed accounts only).
-- * The browser never supplies sender or recipient IDs. Ownership, the 25 MB limit and the actual
--   stored object size are re-checked when the transfer is created AND when it is accepted.
-- * Recipients get metadata only until acceptance succeeds; files are copied into recipient-owned
--   storage by the Edge Function with the service role, verified with SHA-256, then registered
--   atomically. Retries are idempotent and concurrent acceptance is serialized with row locks.
-- =====================================================================================

create table if not exists public.file_transfers (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references auth.users(id) on delete cascade,
  recipient_id uuid not null references auth.users(id) on delete cascade,
  sender_name text,
  sender_email text not null,
  recipient_name text,
  recipient_email text not null,
  message text check (message is null or length(message) <= 500),
  status text not null default 'pending'
    check (status in ('pending', 'accepting', 'accepted', 'rejected', 'cancelled', 'failed', 'expired')),
  request_id uuid,
  total_bytes bigint not null default 0 check (total_bytes >= 0),
  file_count int not null default 0 check (file_count >= 0),
  reserved_bytes bigint not null default 0 check (reserved_bytes >= 0),
  lease_token uuid,
  lease_until timestamptz,
  attempts int not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  responded_at timestamptz,
  cancelled_at timestamptz,
  failed_at timestamptz,
  expired_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint file_transfers_not_self check (sender_id <> recipient_id),
  constraint file_transfers_request_key unique (sender_id, request_id)
);
create index if not exists file_transfers_recipient_idx on public.file_transfers (recipient_id, status, created_at desc);
create index if not exists file_transfers_sender_idx on public.file_transfers (sender_id, status, created_at desc);
create index if not exists file_transfers_expiry_idx on public.file_transfers (expires_at) where status = 'pending';

create table if not exists public.file_transfer_items (
  id uuid primary key default gen_random_uuid(),
  transfer_id uuid not null references public.file_transfers(id) on delete cascade,
  original_file_id uuid references public.documents(id) on delete set null,
  filename text not null,
  original_filename text,
  file_extension text,
  file_size bigint not null check (file_size > 0 and file_size <= 26214400),
  mime_type text,
  content_hash text,
  source_storage_path text not null,
  dest_object_id uuid not null default gen_random_uuid() unique,
  recipient_file_id uuid references public.documents(id) on delete set null,
  verified_sha256 text,
  created_at timestamptz not null default now(),
  constraint file_transfer_items_unique_file unique (transfer_id, original_file_id)
);
create index if not exists file_transfer_items_transfer_idx on public.file_transfer_items (transfer_id);
create index if not exists file_transfer_items_original_idx on public.file_transfer_items (original_file_id);

alter table public.file_transfers enable row level security;
alter table public.file_transfer_items enable row level security;
drop policy if exists "transfer parties read" on public.file_transfers;
create policy "transfer parties read" on public.file_transfers for select to authenticated
  using (sender_id = (select auth.uid()) or recipient_id = (select auth.uid()));
drop policy if exists "transfer parties read items" on public.file_transfer_items;
create policy "transfer parties read items" on public.file_transfer_items for select to authenticated
  using (exists (select 1 from public.file_transfers t where t.id = transfer_id
                  and (t.sender_id = (select auth.uid()) or t.recipient_id = (select auth.uid()))));
-- No direct writes. Only selected columns are readable (no lease tokens, storage paths or hashes).
revoke all on public.file_transfers, public.file_transfer_items from anon, authenticated;
grant select (id, sender_id, recipient_id, sender_name, sender_email, recipient_name, recipient_email, message, status,
              total_bytes, file_count, attempts, last_error, created_at, expires_at, responded_at, cancelled_at,
              failed_at, expired_at, updated_at) on public.file_transfers to authenticated;
grant select (id, transfer_id, original_file_id, filename, file_extension, file_size, mime_type, recipient_file_id, created_at)
  on public.file_transfer_items to authenticated;

-- ---------------------------------------------------------------- email helpers
create or replace function public.lockleaf_normalize_email(p text)
returns text language sql immutable as $$
  select case when e is null or e = '' then null
              when split_part(e, '@', 2) = 'googlemail.com' then split_part(e, '@', 1) || '@gmail.com'
              else e end
    from (select lower(btrim(p)) as e) s
$$;
create or replace function public.lockleaf_gmail_canonical(p text)
returns text language sql immutable as $$
  select case when split_part(e, '@', 2) in ('gmail.com', 'googlemail.com')
              then replace(split_part(split_part(e, '@', 1), '+', 1), '.', '') || '@gmail.com'
              else e end
    from (select lower(btrim(p)) as e) s
$$;
create or replace function public.lockleaf_email_valid(p text, p_gmail_only boolean)
returns boolean language sql immutable as $$
  select p is not null and length(p) <= 254
     and p ~ '^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$'
     and (not p_gmail_only or p ~ '^[a-z0-9]+(\.[a-z0-9]+)*(\+[a-z0-9._-]+)?@gmail\.com$')
$$;

-- Server-side account lookup (confirmed, active accounts only). Never exposed to browsers directly.
create or replace function public.lockleaf_find_recipient(p_email text)
returns table (user_id uuid, email text, full_name text)
language plpgsql stable security definer set search_path = public as $$
declare norm text := public.lockleaf_normalize_email(p_email); canon text := public.lockleaf_gmail_canonical(p_email); n int;
begin
  return query
    select u.id, u.email::text, coalesce(nullif(btrim(p.full_name), ''), nullif(btrim(u.raw_user_meta_data ->> 'full_name'), ''))
      from auth.users u left join public.profiles p on p.id = u.id
     where lower(u.email) = norm and u.email_confirmed_at is not null and u.deleted_at is null
       and (u.banned_until is null or u.banned_until < now())
     limit 1;
  if found then return; end if;
  if split_part(norm, '@', 2) = 'gmail.com' then
    select count(*) into n from auth.users u
     where (lower(u.email) like '%@gmail.com' or lower(u.email) like '%@googlemail.com')
       and public.lockleaf_gmail_canonical(u.email) = canon and u.email_confirmed_at is not null and u.deleted_at is null
       and (u.banned_until is null or u.banned_until < now());
    if n = 1 then
      return query
        select u.id, u.email::text, coalesce(nullif(btrim(p.full_name), ''), nullif(btrim(u.raw_user_meta_data ->> 'full_name'), ''))
          from auth.users u left join public.profiles p on p.id = u.id
         where (lower(u.email) like '%@gmail.com' or lower(u.email) like '%@googlemail.com')
           and public.lockleaf_gmail_canonical(u.email) = canon and u.email_confirmed_at is not null and u.deleted_at is null
           and (u.banned_until is null or u.banned_until < now());
    end if;
  end if;
end $$;

-- ---------------------------------------------------------------- recipient verification (rate limited)
create or replace function public.verify_transfer_recipient(p_email text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_assert_session(); norm text; rec record;
        gmail_only boolean := public.lockleaf_cfg_bool('transfer_gmail_only', true);
begin
  if not public.lockleaf_rate_check(uid, 'recipient_lookup_day', 60, interval '1 day')
     or not public.lockleaf_rate_check(uid, 'recipient_lookup', 10, interval '5 minutes') then
    perform public.lockleaf_security_event(uid, 'rate_limited', jsonb_build_object('bucket', 'recipient_lookup'));
    return jsonb_build_object('status', 'rate_limited');
  end if;
  norm := public.lockleaf_normalize_email(p_email);
  if not public.lockleaf_email_valid(norm, false) then return jsonb_build_object('status', 'invalid_email'); end if;
  if gmail_only and not public.lockleaf_email_valid(norm, true) then return jsonb_build_object('status', 'not_gmail'); end if;
  select * into rec from public.lockleaf_find_recipient(norm);
  if rec.user_id is null then return jsonb_build_object('status', 'not_found'); end if;
  if rec.user_id = uid then return jsonb_build_object('status', 'self'); end if;
  return jsonb_build_object('status', 'found', 'display_name', coalesce(rec.full_name, 'LockLeaf user'), 'email', norm);
end $$;

-- ---------------------------------------------------------------- create transfer
create or replace function public.create_file_transfer(p_recipient_email text, p_document_ids uuid[],
  p_message text default null, p_request_id uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.lockleaf_assert_session();
  lim bigint := public.lockleaf_cfg_int('transfer_max_file_bytes', 26214400);
  max_files int := public.lockleaf_cfg_int('transfer_max_files', 20);
  days int := public.lockleaf_cfg_int('transfer_expiry_days', 7);
  gmail_only boolean := public.lockleaf_cfg_bool('transfer_gmail_only', true);
  norm text; rec record; f record; t public.file_transfers; existing uuid; n int;
  total bigint := 0; msg text; s_email text; s_name text; preview text;
begin
  if p_request_id is not null then
    select id into existing from public.file_transfers where sender_id = uid and request_id = p_request_id;
    if found then return jsonb_build_object('status', 'existing', 'transfer_id', existing); end if;
  end if;
  if p_document_ids is null or cardinality(p_document_ids) = 0 then
    raise exception 'Select at least one file to send.' using hint = 'LL_NO_FILES';
  end if;
  if cardinality(p_document_ids) > max_files then
    raise exception 'You can send up to % files in one transfer.', max_files using hint = 'LL_TOO_MANY';
  end if;
  if (select count(distinct x) from unnest(p_document_ids) x) <> cardinality(p_document_ids) then
    raise exception 'The same file was selected more than once.' using hint = 'LL_DUPLICATE';
  end if;
  msg := nullif(btrim(p_message), '');
  if length(msg) > 500 then raise exception 'Messages can be up to 500 characters.' using hint = 'LL_MESSAGE'; end if;

  -- Recipient identity is re-resolved here; nothing from the browser is trusted.
  norm := public.lockleaf_normalize_email(p_recipient_email);
  if not public.lockleaf_email_valid(norm, gmail_only) then
    raise exception 'Enter a valid Gmail address.' using hint = 'LL_EMAIL';
  end if;
  select * into rec from public.lockleaf_find_recipient(norm);
  if rec.user_id is null then
    raise exception 'No LockLeaf account is registered with this Gmail address.' using hint = 'LL_NO_ACCOUNT';
  end if;
  if rec.user_id = uid then raise exception 'You cannot send files to your own account.' using hint = 'LL_SELF'; end if;

  if not public.lockleaf_rate_check(uid, 'transfer_create', 30, interval '1 hour') then
    raise exception 'You have created too many transfers. Please wait a while and try again.' using hint = 'LL_RATE';
  end if;

  select count(*) into n from public.documents d where d.id = any (p_document_ids) and d.user_id = uid and d.deleted_at is null;
  if n <> cardinality(p_document_ids) then
    raise exception 'One or more selected files are no longer available.' using hint = 'LL_FILE_UNAVAILABLE';
  end if;
  for f in select d.name, d.file_size, d.storage_path, public.lockleaf_object_size(d.storage_path) as actual
             from public.documents d where d.id = any (p_document_ids) loop
    if split_part(f.storage_path, '/', 1) <> uid::text then
      raise exception 'One or more selected files are no longer available.' using hint = 'LL_FILE_UNAVAILABLE';
    end if;
    if f.actual is null then
      raise exception 'The stored copy of "%" could not be found.', f.name using hint = 'LL_NO_OBJECT';
    end if;
    if greatest(f.actual, f.file_size) > lim then
      raise exception 'File exceeds the 25 MB transfer limit. Please select a smaller file.' using detail = f.name, hint = 'LL_TOO_LARGE';
    end if;
    total := total + f.actual;
  end loop;

  select u.email::text, coalesce(nullif(btrim(p.full_name), ''), nullif(btrim(u.raw_user_meta_data ->> 'full_name'), ''))
    into s_email, s_name from auth.users u left join public.profiles p on p.id = u.id where u.id = uid;

  begin
    insert into public.file_transfers (sender_id, recipient_id, sender_name, sender_email, recipient_name, recipient_email,
                                       message, request_id, total_bytes, file_count, expires_at)
    values (uid, rec.user_id, s_name, coalesce(s_email, ''), rec.full_name, norm, msg, p_request_id, total, n,
            now() + make_interval(days => greatest(days, 1)))
    returning * into t;
  exception when unique_violation then
    select id into existing from public.file_transfers where sender_id = uid and request_id = p_request_id;
    return jsonb_build_object('status', 'existing', 'transfer_id', existing);
  end;

  insert into public.file_transfer_items (transfer_id, original_file_id, filename, original_filename, file_extension,
                                          file_size, mime_type, content_hash, source_storage_path)
  select t.id, d.id, d.name, d.original_filename, d.file_extension, public.lockleaf_object_size(d.storage_path),
         d.file_type, d.content_hash, d.storage_path
    from public.documents d where d.id = any (p_document_ids);

  select string_agg(filename, ', ') into preview from (select filename from public.file_transfer_items where transfer_id = t.id order by filename limit 3) x;
  perform public.lockleaf_notify(rec.user_id, 'transfer_received',
    coalesce(s_name, s_email) || ' sent you ' || n || case when n = 1 then ' file' else ' files' end,
    coalesce(msg, preview), jsonb_build_object('view', 'incoming', 'transfer_id', t.id));
  insert into public.audit_logs (user_id, document_id, action, details)
    select uid, d.id, 'transfer_sent', jsonb_build_object('name', d.name, 'to', norm) from public.documents d where d.id = any (p_document_ids);
  perform public.lockleaf_security_event(uid, 'transfer_sent', jsonb_build_object('transfer_id', t.id, 'to', norm, 'files', n, 'bytes', total));
  return jsonb_build_object('status', 'created', 'transfer_id', t.id, 'expires_at', t.expires_at);
end $$;

-- ---------------------------------------------------------------- shared helpers
create or replace function public.lockleaf_transfer_dest_path(p_recipient uuid, p_item public.file_transfer_items)
returns text language sql immutable as $$
  select p_recipient::text || '/transfers/' || p_item.dest_object_id::text || '.' || coalesce(p_item.file_extension, '')
$$;

-- Queue any partially copied objects of a transfer that will never be accepted.
create or replace function public.lockleaf_enqueue_transfer_dest(p_transfer_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare t public.file_transfers; i public.file_transfer_items; p text;
begin
  select * into t from public.file_transfers where id = p_transfer_id;
  if not found or t.attempts = 0 then return; end if;
  for i in select * from public.file_transfer_items where transfer_id = t.id and recipient_file_id is null loop
    p := public.lockleaf_transfer_dest_path(t.recipient_id, i);
    if not exists (select 1 from public.documents where storage_path = p) then
      perform public.lockleaf_enqueue_cleanup(t.recipient_id, p, 'transfer_abandoned');
    end if;
  end loop;
end $$;

create or replace function public.lockleaf_expire_transfers(p_user uuid default null)
returns integer language plpgsql security definer set search_path = public as $$
declare r public.file_transfers; n int := 0;
begin
  for r in select * from public.file_transfers
            where status = 'pending' and expires_at <= now()
              and (p_user is null or sender_id = p_user or recipient_id = p_user)
            for update skip locked loop
    update public.file_transfers set status = 'expired', expired_at = now(), updated_at = now() where id = r.id;
    perform public.lockleaf_enqueue_transfer_dest(r.id);
    perform public.lockleaf_notify(r.sender_id, 'transfer_expired', 'Transfer to ' || r.recipient_email || ' expired',
      'The recipient did not respond in time. Your original files are unchanged.', jsonb_build_object('view', 'outgoing', 'transfer_id', r.id));
    perform public.lockleaf_notify(r.recipient_id, 'transfer_expired', 'Transfer from ' || coalesce(r.sender_name, r.sender_email) || ' expired',
      null, jsonb_build_object('view', 'incoming', 'transfer_id', r.id));
    n := n + 1;
  end loop;
  -- Acceptance attempts whose worker stopped responding return to pending so they can be retried.
  update public.file_transfers
     set status = 'pending', lease_token = null, lease_until = null, reserved_bytes = 0, updated_at = now(),
         last_error = coalesce(last_error, 'The previous attempt did not finish. You can try again.')
   where status = 'accepting' and lease_until < now() - interval '2 minutes'
     and (p_user is null or recipient_id = p_user);
  return n;
end $$;

create or replace function public.refresh_my_transfers()
returns integer language plpgsql security definer set search_path = public as $$
begin
  return public.lockleaf_expire_transfers(public.lockleaf_uid());
end $$;

-- ---------------------------------------------------------------- reject / cancel
create or replace function public.reject_file_transfer(p_transfer_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_assert_session(); t public.file_transfers;
begin
  select * into t from public.file_transfers where id = p_transfer_id and recipient_id = uid for update;
  if not found then raise exception 'Transfer not found.' using hint = 'LL_NOT_FOUND'; end if;
  if t.status = 'pending' and t.expires_at <= now() then
    perform public.lockleaf_expire_transfers(uid);
    return jsonb_build_object('status', 'expired');
  end if;
  if t.status <> 'pending' then
    raise exception 'This transfer can no longer be rejected.' using detail = t.status, hint = 'LL_NOT_PENDING';
  end if;
  update public.file_transfers set status = 'rejected', responded_at = now(), updated_at = now() where id = t.id;
  perform public.lockleaf_enqueue_transfer_dest(t.id);
  perform public.lockleaf_notify(t.sender_id, 'transfer_rejected', coalesce(t.recipient_name, t.recipient_email) || ' declined your transfer',
    t.file_count || case when t.file_count = 1 then ' file was' else ' files were' end || ' not delivered. Your originals are unchanged.',
    jsonb_build_object('view', 'outgoing', 'transfer_id', t.id));
  perform public.lockleaf_security_event(uid, 'transfer_rejected', jsonb_build_object('transfer_id', t.id, 'from', t.sender_email));
  return jsonb_build_object('status', 'rejected');
end $$;

create or replace function public.cancel_file_transfer(p_transfer_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_assert_session(); t public.file_transfers;
begin
  select * into t from public.file_transfers where id = p_transfer_id and sender_id = uid for update;
  if not found then raise exception 'Transfer not found.' using hint = 'LL_NOT_FOUND'; end if;
  if t.status = 'pending' and t.expires_at <= now() then
    perform public.lockleaf_expire_transfers(uid);
    return jsonb_build_object('status', 'expired');
  end if;
  if t.status = 'accepting' then
    raise exception 'The recipient is accepting this transfer right now. Try again in a moment.' using hint = 'LL_BUSY';
  end if;
  if t.status <> 'pending' then
    raise exception 'Only pending transfers can be cancelled.' using detail = t.status, hint = 'LL_NOT_PENDING';
  end if;
  update public.file_transfers set status = 'cancelled', cancelled_at = now(), updated_at = now() where id = t.id;
  perform public.lockleaf_enqueue_transfer_dest(t.id);
  perform public.lockleaf_notify(t.recipient_id, 'transfer_cancelled', coalesce(t.sender_name, t.sender_email) || ' cancelled a transfer',
    'The files are no longer available to accept.', jsonb_build_object('view', 'incoming', 'transfer_id', t.id));
  perform public.lockleaf_security_event(uid, 'transfer_cancelled', jsonb_build_object('transfer_id', t.id, 'to', t.recipient_email));
  return jsonb_build_object('status', 'cancelled');
end $$;

-- A sender permanently deleting a file fails any pending transfer that still needs it.
create or replace function public.lockleaf_transfer_source_deleted()
returns trigger language plpgsql security definer set search_path = public as $$
declare t public.file_transfers;
begin
  for t in select ft.* from public.file_transfers ft
            where ft.status = 'pending' and exists (select 1 from public.file_transfer_items i where i.transfer_id = ft.id and i.original_file_id = old.id)
            for update loop
    update public.file_transfers set status = 'failed', failed_at = now(), updated_at = now(),
           last_error = 'The sender permanently deleted "' || old.name || '".' where id = t.id;
    perform public.lockleaf_enqueue_transfer_dest(t.id);
    perform public.lockleaf_notify(t.recipient_id, 'transfer_failed', 'A transfer from ' || coalesce(t.sender_name, t.sender_email) || ' is no longer available',
      'The sender deleted one of the files.', jsonb_build_object('view', 'incoming', 'transfer_id', t.id));
    perform public.lockleaf_notify(t.sender_id, 'transfer_failed', 'Transfer to ' || t.recipient_email || ' failed',
      'You permanently deleted "' || old.name || '" before it was accepted.', jsonb_build_object('view', 'outgoing', 'transfer_id', t.id));
  end loop;
  return old;
end $$;
drop trigger if exists lockleaf_documents_transfer_source on public.documents;
create trigger lockleaf_documents_transfer_source before delete on public.documents
  for each row execute function public.lockleaf_transfer_source_deleted();

-- ---------------------------------------------------------------- acceptance (service role only)
create or replace function public.svc_begin_transfer_accept(p_transfer_id uuid, p_user_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  t public.file_transfers; it record; bad text; used bigint; items jsonb;
  lim bigint := public.lockleaf_cfg_int('transfer_max_file_bytes', 26214400);
  quota bigint := public.lockleaf_cfg_int('quota_bytes', 524288000);
begin
  select * into t from public.file_transfers where id = p_transfer_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if t.recipient_id <> p_user_id then return jsonb_build_object('status', 'forbidden'); end if;
  if t.status = 'accepted' then return jsonb_build_object('status', 'already_accepted'); end if;
  if t.status = 'accepting' and t.lease_until > now() then return jsonb_build_object('status', 'in_progress'); end if;
  if t.status not in ('pending', 'accepting') then return jsonb_build_object('status', 'not_pending', 'transfer_status', t.status); end if;
  if t.expires_at <= now() then
    update public.file_transfers set status = 'pending' where id = t.id and status = 'accepting';
    perform public.lockleaf_expire_transfers(p_user_id);
    return jsonb_build_object('status', 'expired');
  end if;

  for it in select i.*, public.lockleaf_object_size(i.source_storage_path) as actual
              from public.file_transfer_items i where i.transfer_id = t.id loop
    if it.file_size > lim or coalesce(it.actual, 0) > lim then
      bad := 'File exceeds the 25 MB transfer limit. Please select a smaller file.'; exit;
    end if;
    if it.actual is null or split_part(it.source_storage_path, '/', 1) <> t.sender_id::text then
      bad := format('"%s" is no longer available from the sender.', it.filename); exit;
    end if;
    if it.actual <> it.file_size then
      bad := format('"%s" changed after it was sent.', it.filename); exit;
    end if;
  end loop;
  if bad is not null then
    update public.file_transfers set status = 'failed', failed_at = now(), last_error = bad, lease_token = null,
           lease_until = null, reserved_bytes = 0, updated_at = now() where id = t.id;
    perform public.lockleaf_enqueue_transfer_dest(t.id);
    perform public.lockleaf_notify(t.recipient_id, 'transfer_failed', 'A transfer could not be accepted', bad, jsonb_build_object('view', 'incoming', 'transfer_id', t.id));
    perform public.lockleaf_notify(t.sender_id, 'transfer_failed', 'Transfer to ' || t.recipient_email || ' failed', bad, jsonb_build_object('view', 'outgoing', 'transfer_id', t.id));
    return jsonb_build_object('status', 'failed', 'error', bad);
  end if;

  -- Quota is checked under the same per-user lock that serializes document registration.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));
  used := public.lockleaf_usage(p_user_id) - case when t.status = 'accepting' then t.reserved_bytes else 0 end;
  if used + t.total_bytes > quota then
    update public.file_transfers set status = 'pending', lease_token = null, lease_until = null, reserved_bytes = 0,
           last_error = 'Not enough storage space to accept these files.', updated_at = now() where id = t.id;
    return jsonb_build_object('status', 'quota_exceeded', 'needed', t.total_bytes, 'available', greatest(quota - used, 0));
  end if;

  update public.file_transfers
     set status = 'accepting', lease_token = gen_random_uuid(), lease_until = now() + interval '5 minutes',
         attempts = attempts + 1, reserved_bytes = total_bytes, last_error = null, updated_at = now()
   where id = t.id returning * into t;
  delete from public.storage_cleanup_queue q using public.file_transfer_items i
   where i.transfer_id = t.id and q.user_id = p_user_id and q.object_path = public.lockleaf_transfer_dest_path(t.recipient_id, i);
  select jsonb_agg(jsonb_build_object('item_id', i.id, 'source_path', i.source_storage_path,
                   'dest_path', public.lockleaf_transfer_dest_path(t.recipient_id, i), 'size', i.file_size,
                   'content_hash', i.content_hash, 'filename', i.filename, 'mime_type', i.mime_type,
                   'verified_sha256', i.verified_sha256,
                   'dest_exists', public.lockleaf_object_size(public.lockleaf_transfer_dest_path(t.recipient_id, i)) is not null) order by i.created_at, i.id)
    into items from public.file_transfer_items i where i.transfer_id = t.id;
  return jsonb_build_object('status', 'ok', 'lease_token', t.lease_token, 'lease_until', t.lease_until, 'items', items);
end $$;

create or replace function public.svc_complete_transfer_accept(p_transfer_id uuid, p_user_id uuid, p_lease_token uuid, p_results jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  t public.file_transfers; it public.file_transfer_items; res jsonb; sha text; folder uuid;
  stem text; tail text; candidate text; k int; doc_ids uuid[] := '{}'; dest text;
begin
  select * into t from public.file_transfers where id = p_transfer_id for update;
  if not found or t.recipient_id <> p_user_id then return jsonb_build_object('status', 'forbidden'); end if;
  if t.status = 'accepted' then return jsonb_build_object('status', 'already_accepted'); end if;
  if t.status <> 'accepting' or t.lease_token is distinct from p_lease_token then return jsonb_build_object('status', 'stale'); end if;
  if jsonb_typeof(p_results) <> 'array' then raise exception 'Invalid verification results' using hint = 'LL_VERIFY'; end if;

  -- Release the reservation first; the documents guard re-checks quota under the per-user lock.
  update public.file_transfers set reserved_bytes = 0 where id = t.id;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':received-folder', 3));
  select id into folder from public.folders
   where user_id = p_user_id and parent_id is null and deleted_at is null and name = 'Received files' order by created_at limit 1;
  if folder is null then
    insert into public.folders (user_id, name, parent_id) values (p_user_id, 'Received files', null) returning id into folder;
  end if;

  perform set_config('lockleaf.audit_action', 'transfer_received', true);
  perform set_config('lockleaf.audit_details', jsonb_build_object('from', t.sender_email)::text, true);
  for it in select * from public.file_transfer_items where transfer_id = t.id order by created_at, id loop
    select r into res from jsonb_array_elements(p_results) r where r ->> 'item_id' = it.id::text limit 1;
    sha := lower(res ->> 'sha256');
    if res is null or sha is null or sha !~ '^[0-9a-f]{64}$' then
      raise exception 'Missing verification result for %', it.filename using hint = 'LL_VERIFY';
    end if;
    dest := public.lockleaf_transfer_dest_path(t.recipient_id, it);
    stem := case when position('.' in it.filename) > 1 then regexp_replace(it.filename, '\.[^.]*$', '') else it.filename end;
    tail := case when position('.' in it.filename) > 1 then substring(it.filename from '\.[^.]*$') else '' end;
    candidate := it.filename; k := 1;
    while exists (select 1 from public.documents d where d.user_id = p_user_id and d.folder_id = folder and d.deleted_at is null and d.name = candidate) loop
      k := k + 1; candidate := stem || ' (' || k || ')' || tail;
    end loop;
    insert into public.documents (id, user_id, folder_id, name, original_filename, storage_path, file_type, file_size,
                                  content_hash, integrity_status, integrity_checked_at)
    values (it.dest_object_id, p_user_id, folder, left(candidate, 200), coalesce(it.original_filename, it.filename), dest,
            coalesce(it.mime_type, 'application/octet-stream'), it.file_size, sha, 'verified', now());
    update public.file_transfer_items set recipient_file_id = it.dest_object_id, verified_sha256 = sha where id = it.id;
    doc_ids := doc_ids || it.dest_object_id;
  end loop;
  perform set_config('lockleaf.audit_action', '', true);
  perform set_config('lockleaf.audit_details', '', true);

  update public.file_transfers set status = 'accepted', responded_at = now(), lease_token = null, lease_until = null,
         reserved_bytes = 0, last_error = null, updated_at = now() where id = t.id;
  perform public.lockleaf_notify(t.sender_id, 'transfer_accepted', coalesce(t.recipient_name, t.recipient_email) || ' accepted your transfer',
    t.file_count || case when t.file_count = 1 then ' file was' else ' files were' end || ' delivered.',
    jsonb_build_object('view', 'outgoing', 'transfer_id', t.id));
  perform public.lockleaf_security_event(p_user_id, 'transfer_accepted', jsonb_build_object('transfer_id', t.id, 'from', t.sender_email, 'files', t.file_count));
  return jsonb_build_object('status', 'accepted', 'folder_id', folder, 'document_ids', to_jsonb(doc_ids));
end $$;

-- Records a verified copy so an interrupted acceptance can resume without copying it again.
create or replace function public.svc_record_item_copy(p_transfer_id uuid, p_user_id uuid, p_lease_token uuid, p_item_id uuid, p_sha256 text)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  if p_sha256 is null or lower(p_sha256) !~ '^[0-9a-f]{64}$' then return false; end if;
  update public.file_transfer_items i set verified_sha256 = lower(p_sha256)
    from public.file_transfers t
   where i.id = p_item_id and i.transfer_id = t.id and t.id = p_transfer_id and t.recipient_id = p_user_id
     and t.status = 'accepting' and t.lease_token = p_lease_token;
  return found;
end $$;

create or replace function public.svc_abort_transfer_accept(p_transfer_id uuid, p_user_id uuid, p_lease_token uuid,
  p_error text, p_retryable boolean, p_leftover_paths text[] default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t public.file_transfers; p text; msg text := left(coalesce(nullif(btrim(p_error), ''), 'The transfer could not be completed.'), 300);
begin
  select * into t from public.file_transfers where id = p_transfer_id for update;
  if not found or t.recipient_id <> p_user_id then return jsonb_build_object('status', 'forbidden'); end if;
  if p_leftover_paths is not null then
    foreach p in array p_leftover_paths loop
      if split_part(p, '/', 1) = p_user_id::text and split_part(p, '/', 2) = 'transfers'
         and not exists (select 1 from public.documents where storage_path = p) then
        perform public.lockleaf_enqueue_cleanup(p_user_id, p, 'transfer_failed');
      end if;
    end loop;
  end if;
  if t.status <> 'accepting' or t.lease_token is distinct from p_lease_token then return jsonb_build_object('status', 'stale'); end if;
  if p_retryable then
    update public.file_transfers set status = 'pending', lease_token = null, lease_until = null, reserved_bytes = 0,
           last_error = msg, updated_at = now() where id = t.id;
    return jsonb_build_object('status', 'pending', 'error', msg);
  end if;
  update public.file_transfers set status = 'failed', failed_at = now(), lease_token = null, lease_until = null,
         reserved_bytes = 0, last_error = msg, updated_at = now() where id = t.id;
  perform public.lockleaf_enqueue_transfer_dest(t.id);
  perform public.lockleaf_notify(t.recipient_id, 'transfer_failed', 'A transfer could not be accepted', msg, jsonb_build_object('view', 'incoming', 'transfer_id', t.id));
  perform public.lockleaf_notify(t.sender_id, 'transfer_failed', 'Transfer to ' || t.recipient_email || ' failed', msg, jsonb_build_object('view', 'outgoing', 'transfer_id', t.id));
  return jsonb_build_object('status', 'failed', 'error', msg);
end $$;

-- ---------------------------------------------------------------- scheduled expiry (pg_cron when available)
do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('lockleaf-expire-transfers', '*/15 * * * *', 'select public.lockleaf_expire_transfers(null)');
  end if;
exception when others then raise notice 'pg_cron scheduling skipped: %', sqlerrm;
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
grant execute on function public.lockleaf_tsquery(text) to authenticated;
grant execute on function public.svc_resolve_share(text, text, text, text, text) to service_role;
grant execute on function public.svc_begin_transfer_accept(uuid, uuid) to service_role;
grant execute on function public.svc_complete_transfer_accept(uuid, uuid, uuid, jsonb) to service_role;
grant execute on function public.svc_abort_transfer_accept(uuid, uuid, uuid, text, boolean, text[]) to service_role;
grant execute on function public.svc_record_item_copy(uuid, uuid, uuid, uuid, text) to service_role;
grant execute on function public.lockleaf_expire_transfers(uuid) to service_role;
do $$ declare f text; begin
  foreach f in array array['verify_transfer_recipient(text)', 'create_file_transfer(text,uuid[],text,uuid)',
    'refresh_my_transfers()', 'reject_file_transfer(uuid)', 'cancel_file_transfer(uuid)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- Ask PostgREST to pick up the new tables and functions straight away.
notify pgrst, 'reload schema';
