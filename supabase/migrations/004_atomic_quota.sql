-- LockLeaf 2.1: serialize quota checks per owner to prevent concurrent inserts exceeding quota.
-- Additive and repeatable. Existing rows, table names, storage paths and bucket are preserved.
-- Run after 002_multiformat.sql and 003_grants.sql.

create or replace function public.documents_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  ext text;
  used bigint;
begin
  -- Serialize registration for this owner. The lock is held until the transaction commits.
  perform pg_advisory_xact_lock(hashtextextended(new.user_id::text, 0));

  ext := lower(substring(coalesce(new.original_filename, new.name) from '\.([A-Za-z0-9]{1,10})$'));
  if ext is null or not (ext = any (public.allowed_extensions())) then
    raise exception 'file type not allowed';
  end if;
  new.file_extension := ext;

  if new.file_size is null or new.file_size <= 0 or new.file_size > 26214400 then
    raise exception 'file too large';
  end if;

  select coalesce(sum(d.file_size), 0)
    into used
    from public.documents d
   where d.user_id = new.user_id
     and (tg_op = 'INSERT' or d.id <> new.id);

  if used + new.file_size > 524288000 then
    raise exception 'storage quota exceeded';
  end if;

  return new;
end;
$$;

drop trigger if exists documents_guard_trg on public.documents;
create trigger documents_guard_trg
before insert or update of user_id, file_size, original_filename, name
on public.documents
for each row execute function public.documents_guard();

-- Indexes used by the existing library screens and filters.
create index if not exists documents_user_folder_live_idx
  on public.documents (user_id, folder_id, created_at desc)
  where deleted_at is null;
create index if not exists documents_user_category_live_idx
  on public.documents (user_id, category)
  where deleted_at is null;
create index if not exists documents_user_extension_idx
  on public.documents (user_id, file_extension);
create index if not exists folders_user_parent_live_idx
  on public.folders (user_id, parent_id)
  where deleted_at is null;

-- Keep the existing private bucket and enforce the configured per-object limit.
update storage.buckets
   set public = false,
       file_size_limit = 26214400
 where id = 'vault-documents';
