-- =====================================================================================
-- LockLeaf · 010 Private Vault recovery
-- Run after 009. Additive and safe to re-run. Changes no existing table, policy or function.
--
-- The vault stays end-to-end encrypted. LockLeaf never stores anything that can open it:
-- * A recovery key is generated in the browser and shown once to the user. It wraps the same vault
--   master key a second time (HKDF-SHA256 → AES-256-GCM key wrap). Only that wrapped copy is stored.
-- * Recovery needs BOTH a time-limited, single-use e-mail link (a request below, confirmed by signing
--   in through Supabase Auth's e-mail link, which the access token records in its "amr" claim) AND the
--   recovery key. The browser unwraps the master key with the recovery key and wraps it again with
--   the new passphrase, so every vault file stays readable. Nothing is re-encrypted or deleted.
-- =====================================================================================

-- ---------------------------------------------------------------- recovery-wrapped vault key
create table if not exists public.vault_recovery_keys (
  user_id uuid primary key references auth.users(id) on delete cascade,
  kdf text not null default 'HKDF-SHA256' check (kdf = 'HKDF-SHA256'),
  salt text not null check (length(salt) between 16 and 200),
  wrapped_key text not null check (length(wrapped_key) between 40 and 400),
  wrap_iv text not null check (length(wrap_iv) between 12 and 40),
  key_hint text check (key_hint is null or key_hint ~ '^[0-9A-Z]{4}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.vault_recovery_keys enable row level security;
drop policy if exists "own vault recovery key" on public.vault_recovery_keys;
create policy "own vault recovery key" on public.vault_recovery_keys for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.vault_recovery_keys from anon, authenticated;
grant select on public.vault_recovery_keys to authenticated;

-- ---------------------------------------------------------------- e-mailed recovery requests
-- Browsers never read or write this table; only the functions below do. Tokens are stored as SHA-256.
create table if not exists public.vault_recovery_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  token_hash text not null unique,
  status text not null default 'pending' check (status in ('pending', 'used', 'expired', 'cancelled')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  request_ip text,
  user_agent text
);
create index if not exists vault_recovery_requests_user_idx on public.vault_recovery_requests (user_id, created_at desc);
alter table public.vault_recovery_requests enable row level security;
revoke all on public.vault_recovery_requests from anon, authenticated;

-- True when the caller's session was created by Supabase Auth's e-mail link (or e-mail code) at or
-- after p_since. The "amr" claim is written by Supabase Auth and cannot be set by the browser.
create or replace function public.lockleaf_email_link_since(p_since timestamptz)
returns boolean language sql stable set search_path = public as $$
  select exists (
    select 1 from jsonb_array_elements(case when jsonb_typeof(auth.jwt() -> 'amr') = 'array' then auth.jwt() -> 'amr' else '[]'::jsonb end) a
     where a ->> 'method' in ('otp', 'magiclink')
       and (a ->> 'timestamp') ~ '^[0-9]+(\.[0-9]+)?$'
       and to_timestamp((a ->> 'timestamp')::double precision) >= p_since - interval '60 seconds')
$$;

-- Validates a request for the caller. Returns the row when it is usable, or a status word.
create or replace function public.lockleaf_vault_recovery_state(p_uid uuid, p_request_id uuid, p_token text, p_lock boolean)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare r public.vault_recovery_requests;
begin
  if p_request_id is null or p_token is null or length(p_token) not between 20 and 100 then return jsonb_build_object('status', 'invalid'); end if;
  if p_lock then
    select * into r from public.vault_recovery_requests where id = p_request_id and user_id = p_uid for update;
  else
    select * into r from public.vault_recovery_requests where id = p_request_id and user_id = p_uid;
  end if;
  if not found or r.token_hash <> encode(sha256(convert_to(p_token, 'UTF8')), 'hex') then return jsonb_build_object('status', 'invalid'); end if;
  if r.status = 'used' then return jsonb_build_object('status', 'used'); end if;
  if r.status = 'cancelled' then return jsonb_build_object('status', 'superseded'); end if;
  if r.status = 'expired' or r.expires_at <= now() then
    update public.vault_recovery_requests set status = 'expired' where id = r.id and status = 'pending';
    return jsonb_build_object('status', 'expired');
  end if;
  if not public.lockleaf_email_link_since(r.created_at) then return jsonb_build_object('status', 'email_required', 'expires_at', r.expires_at); end if;
  return jsonb_build_object('status', 'ready', 'expires_at', r.expires_at, 'created_at', r.created_at);
end $$;

-- ---------------------------------------------------------------- set or replace the recovery key
create or replace function public.set_vault_recovery_key(p_salt text, p_wrapped_key text, p_wrap_iv text, p_key_hint text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_assert_session(); existed boolean;
begin
  if not exists (select 1 from public.vault_keys where user_id = uid) then
    raise exception 'Set up the vault first.' using hint = 'LL_VAULT';
  end if;
  existed := exists (select 1 from public.vault_recovery_keys where user_id = uid);
  insert into public.vault_recovery_keys (user_id, salt, wrapped_key, wrap_iv, key_hint)
  values (uid, p_salt, p_wrapped_key, p_wrap_iv, upper(nullif(btrim(p_key_hint), '')))
  on conflict (user_id) do update set salt = excluded.salt, wrapped_key = excluded.wrapped_key, wrap_iv = excluded.wrap_iv,
    key_hint = excluded.key_hint, updated_at = now();
  -- A new key makes any e-mailed link that was waiting for the old one useless.
  update public.vault_recovery_requests set status = 'cancelled' where user_id = uid and status = 'pending';
  perform public.lockleaf_security_event(uid, case when existed then 'vault_recovery_key_replaced' else 'vault_recovery_key_created' end, '{}'::jsonb);
  return jsonb_build_object('status', 'saved', 'replaced', existed);
end $$;

-- ---------------------------------------------------------------- request a recovery link
-- Returns a one-time token that the browser puts in the e-mail link's address. On its own it opens
-- nothing: completing recovery also needs a session created from that e-mail and the recovery key.
create or replace function public.start_vault_recovery()
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare uid uuid := public.lockleaf_assert_session(); tok text; r public.vault_recovery_requests;
begin
  if not exists (select 1 from public.vault_keys where user_id = uid) then return jsonb_build_object('status', 'no_vault'); end if;
  if not exists (select 1 from public.vault_recovery_keys where user_id = uid) then return jsonb_build_object('status', 'no_recovery_key'); end if;
  if not public.lockleaf_rate_check(uid, 'vault_recovery', 5, interval '1 hour') then
    perform public.lockleaf_security_event(uid, 'rate_limited', jsonb_build_object('bucket', 'vault_recovery'));
    return jsonb_build_object('status', 'rate_limited');
  end if;
  update public.vault_recovery_requests set status = 'cancelled' where user_id = uid and status = 'pending';
  tok := translate(rtrim(encode(gen_random_bytes(32), 'base64'), '='), '+/', '-_');
  insert into public.vault_recovery_requests (user_id, token_hash, expires_at, request_ip, user_agent)
  values (uid, encode(sha256(convert_to(tok, 'UTF8')), 'hex'), now() + interval '30 minutes', public.lockleaf_request_ip(), public.lockleaf_request_ua())
  returning * into r;
  perform public.lockleaf_security_event(uid, 'vault_recovery_requested', jsonb_build_object('request_id', r.id));
  return jsonb_build_object('status', 'created', 'request_id', r.id, 'token', tok, 'expires_at', r.expires_at);
end $$;

-- Called when the user opens the e-mailed link. Changes nothing except marking a stale request expired.
create or replace function public.check_vault_recovery(p_request_id uuid, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_assert_session(); st jsonb; k public.vault_recovery_keys;
begin
  st := public.lockleaf_vault_recovery_state(uid, p_request_id, p_token, false);
  if st ->> 'status' <> 'ready' then return st; end if;
  select * into k from public.vault_recovery_keys where user_id = uid;
  if not found then return jsonb_build_object('status', 'no_recovery_key'); end if;
  return st || jsonb_build_object('key_hint', k.key_hint, 'key_created_at', k.updated_at);
end $$;

-- Saves the re-wrapped vault key (and the replacement recovery key) and uses up the request, atomically.
create or replace function public.complete_vault_recovery(p_request_id uuid, p_token text, p_iterations int, p_salt text,
  p_wrapped_key text, p_wrap_iv text, p_recovery jsonb default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_assert_session(); st jsonb; n int;
begin
  st := public.lockleaf_vault_recovery_state(uid, p_request_id, p_token, true);
  if st ->> 'status' <> 'ready' then return st; end if;
  if p_iterations is null or p_iterations not between 100000 and 5000000 then
    raise exception 'Invalid key derivation settings' using hint = 'LL_VAULT';
  end if;
  update public.vault_keys set iterations = p_iterations, salt = p_salt, wrapped_key = p_wrapped_key, wrap_iv = p_wrap_iv,
         key_version = key_version + 1 where user_id = uid;
  get diagnostics n = row_count;
  if n = 0 then return jsonb_build_object('status', 'no_vault'); end if;
  if p_recovery is not null then
    insert into public.vault_recovery_keys (user_id, salt, wrapped_key, wrap_iv, key_hint)
    values (uid, p_recovery ->> 'salt', p_recovery ->> 'wrapped_key', p_recovery ->> 'wrap_iv', upper(nullif(btrim(p_recovery ->> 'key_hint'), '')))
    on conflict (user_id) do update set salt = excluded.salt, wrapped_key = excluded.wrapped_key, wrap_iv = excluded.wrap_iv,
      key_hint = excluded.key_hint, updated_at = now();
  end if;
  update public.vault_recovery_requests set status = 'used', used_at = now() where id = p_request_id;
  update public.vault_recovery_requests set status = 'cancelled' where user_id = uid and status = 'pending';
  perform public.lockleaf_security_event(uid, 'vault_recovered', jsonb_build_object('request_id', p_request_id, 'new_recovery_key', p_recovery is not null));
  perform public.lockleaf_notify(uid, 'vault_recovered', 'Your Private Vault passphrase was reset',
    'The vault was recovered with your recovery key and e-mail link. If this was not you, change your account password now.', jsonb_build_object('view', 'security'));
  return jsonb_build_object('status', 'recovered');
end $$;

-- ---------------------------------------------------------------- privileges
revoke all on function public.lockleaf_email_link_since(timestamptz) from public, anon, authenticated;
revoke all on function public.lockleaf_vault_recovery_state(uuid, uuid, text, boolean) from public, anon, authenticated;
do $$ declare f text; begin
  foreach f in array array['set_vault_recovery_key(text,text,text,text)', 'start_vault_recovery()', 'check_vault_recovery(uuid,text)',
    'complete_vault_recovery(uuid,text,integer,text,text,text,jsonb)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

notify pgrst, 'reload schema';
