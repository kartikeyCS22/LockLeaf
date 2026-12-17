-- LockLeaf 2.3: append-only, per-user file audit trail.
-- Existing audit_logs table is created by the original LockLeaf SQL setup. This migration
-- is safe to apply to projects where that table already exists.
create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  document_id uuid references public.documents(id) on delete set null,
  action text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.audit_logs
  add column if not exists document_id uuid references public.documents(id) on delete set null,
  add column if not exists details jsonb not null default '{}'::jsonb,
  add column if not exists created_at timestamptz not null default now();

create index if not exists audit_logs_user_created_id_idx
  on public.audit_logs (user_id, created_at desc, id desc);

alter table public.audit_logs enable row level security;
do $$
declare policy_row record;
begin
  for policy_row in
    select policyname from pg_policies
    where schemaname = 'public' and tablename = 'audit_logs'
  loop
    execute format('drop policy %I on public.audit_logs', policy_row.policyname);
  end loop;
end;
$$;

create policy "Users can read own audit logs"
  on public.audit_logs for select to authenticated
  using (user_id = (select auth.uid()));

-- No direct client writes. The trigger/RPC functions below are the only write paths.
revoke all on table public.audit_logs from public, anon, authenticated;
grant select on public.audit_logs to authenticated;

create or replace function public.lockleaf_audit_document_change()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  event_name text;
  file_label text;
  owner_id uuid;
  doc_id uuid;
begin
  if tg_op = 'INSERT' then
    event_name := 'upload';
    file_label := new.name;
    owner_id := new.user_id;
    doc_id := new.id;
  elsif tg_op = 'DELETE' then
    event_name := 'purge';
    file_label := old.name;
    owner_id := old.user_id;
    doc_id := old.id;
  else
    if old.deleted_at is null and new.deleted_at is not null then
      event_name := 'delete';
    elsif old.name is distinct from new.name then
      event_name := 'rename';
    elsif old.folder_id is distinct from new.folder_id then
      event_name := 'move';
    else
      return new;
    end if;
    file_label := new.name;
    owner_id := new.user_id;
    doc_id := new.id;
  end if;

  insert into public.audit_logs(user_id, document_id, action, details)
  values (owner_id, doc_id, event_name,
    jsonb_build_object('name', file_label));

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

drop trigger if exists lockleaf_audit_documents_insert on public.documents;
drop trigger if exists lockleaf_audit_documents_update on public.documents;
drop trigger if exists lockleaf_audit_documents_delete on public.documents;
create trigger lockleaf_audit_documents_insert
  after insert on public.documents
  for each row execute function public.lockleaf_audit_document_change();
create trigger lockleaf_audit_documents_update
  after update of name, folder_id, deleted_at on public.documents
  for each row execute function public.lockleaf_audit_document_change();
create trigger lockleaf_audit_documents_delete
  before delete on public.documents
  for each row execute function public.lockleaf_audit_document_change();

-- Preview/download events cannot be inferred from documents table changes.
-- This narrowly scoped RPC validates ownership and permits only those two event types.
create or replace function public.record_file_access(p_document_id uuid, p_action text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  actor uuid := auth.uid();
  file_label text;
begin
  if actor is null then raise exception 'Authentication required'; end if;
  if p_action not in ('preview', 'download') then raise exception 'Unsupported activity type'; end if;

  select name into file_label
  from public.documents
  where id = p_document_id and user_id = actor;

  if not found then raise exception 'File not found'; end if;

  insert into public.audit_logs(user_id, document_id, action, details)
  values (actor, p_document_id, p_action, jsonb_build_object('name', file_label));
end;
$$;

revoke all on function public.lockleaf_audit_document_change() from public, anon, authenticated;
revoke all on function public.record_file_access(uuid, text) from public, anon;
grant execute on function public.record_file_access(uuid, text) to authenticated;

-- Realtime is optional. If the project already publishes audit_logs, the client subscribes;
-- otherwise the Activity page refreshes every 30 seconds.
