-- LockLeaf 2.0 migration: safe and additive. Existing tables, rows and files are kept. Run once in the SQL Editor.
-- Keep the limits below in sync with MAX_FILE and QUOTA in js/config.js (25 MB per file, 500 MB per user).

alter table public.documents add column if not exists file_extension text, add column if not exists category text;
update public.documents set file_extension = lower(substring(coalesce(original_filename, name) from '\.([A-Za-z0-9]{1,10})$')) where file_extension is null;
alter table public.documents drop constraint if exists documents_file_type_check;          -- removes the old PDF-only rule
alter table public.documents alter column file_type set default 'application/octet-stream';
alter table public.profiles add column if not exists email text;
update public.profiles p set email = u.email from auth.users u where u.id = p.id and p.email is null;
create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path = public as $$
begin insert into profiles (id, full_name, email) values (new.id, new.raw_user_meta_data->>'full_name', new.email) on conflict do nothing; return new; end $$;

create index if not exists documents_category_idx on public.documents (user_id, category) where deleted_at is null;
create index if not exists documents_ext_idx on public.documents (user_id, file_extension);

-- Server-side allowlist, size limit and quota (the browser checks are only for convenience)
create or replace function public.allowed_extensions() returns text[] language sql immutable as $$ select array['pdf','doc','docx','txt','rtf','odt','xls','xlsx','csv','ods','ppt','pptx','ppsx','odp','png','jpg','jpeg','webp','gif','svg','zip','rar','7z','mp3','wav','aac','ogg','m4a','mp4','webm','mov','mkv','json','xml','html','css','js','py','java','sql','md','log','ts','c','cpp','cs','go','rs','php','rb','sh','yml','yaml','toml','ini','tex']::text[] $$;
create or replace function public.documents_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare ext text; used bigint;
begin
  ext := lower(substring(new.storage_path from '\.([A-Za-z0-9]{1,10})$'));
  if ext is null or not (ext = any (public.allowed_extensions())) then raise exception 'file type not allowed'; end if;
  new.file_extension := ext;
  if new.file_size > 26214400 then raise exception 'file too large'; end if;
  select coalesce(sum(file_size), 0) into used from public.documents where user_id = new.user_id;   -- includes recycle bin
  if used + new.file_size > 524288000 then raise exception 'storage quota exceeded'; end if;
  return new;
end $$;
drop trigger if exists documents_guard_trg on public.documents;
create trigger documents_guard_trg before insert on public.documents for each row execute function public.documents_guard();

create or replace function public.storage_used() returns bigint language sql stable security invoker set search_path = public as
$$ select coalesce(sum(file_size), 0)::bigint from public.documents $$;   -- RLS limits this to the caller's own rows
revoke execute on function public.storage_used() from public, anon;
grant execute on function public.storage_used() to authenticated;

-- Storage: private bucket, owner-only paths, allowed extensions only
update storage.buckets set public = false, allowed_mime_types = null where id = 'vault-documents';
drop policy if exists "vault insert" on storage.objects;
create policy "vault insert" on storage.objects for insert to authenticated with check (
  bucket_id = 'vault-documents' and (storage.foldername(name))[1] = auth.uid()::text and lower(name) ~ '\.(pdf|doc|docx|txt|rtf|odt|xls|xlsx|csv|ods|ppt|pptx|ppsx|odp|png|jpg|jpeg|webp|gif|svg|zip|rar|7z|mp3|wav|aac|ogg|m4a|mp4|webm|mov|mkv|json|xml|html|css|js|py|java|sql|md|log|ts|c|cpp|cs|go|rs|php|rb|sh|yml|yaml|toml|ini|tex)$');
