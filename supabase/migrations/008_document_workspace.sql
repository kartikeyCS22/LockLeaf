-- =====================================================================================
-- LockLeaf 3.0 · 008 document workspace
-- Run after 007. Additive and safe to re-run.
-- Adds: version history (add / restore / delete, pruning, storage accounting),
-- PDF annotations, per-page full-text index with highlighted snippets, and
-- user-approved application of classification suggestions.
-- =====================================================================================

-- ---------------------------------------------------------------- version history
alter table public.document_versions
  add column if not exists content_hash text,
  add column if not exists file_type text,
  add column if not exists original_filename text,
  add column if not exists uploaded_at timestamptz,
  add column if not exists note text;
do $$ begin
  alter table public.document_versions add constraint document_versions_note_len check (note is null or length(note) <= 200);
exception when duplicate_object then null; end $$;
create index if not exists document_versions_doc_idx on public.document_versions (document_id, version_number desc);
create index if not exists document_versions_user_idx on public.document_versions (user_id);
-- Writes go through the functions below only.
revoke all on public.document_versions from anon, authenticated;
grant select on public.document_versions to authenticated;

create or replace function public.lockleaf_object_size(p_path text)
returns bigint language plpgsql stable security definer set search_path = public as $$
declare s bigint; ok boolean;
begin
  select true, (metadata ->> 'size')::bigint into ok, s from storage.objects where bucket_id = 'vault-documents' and name = p_path;
  if not coalesce(ok, false) then return null; end if;
  return coalesce(s, 0);
end $$;

create or replace function public.add_document_version(p_document_id uuid, p_new_path text, p_content_hash text default null,
  p_file_type text default null, p_original_filename text default null, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); d public.documents; v int; actual bigint; old_ext text; new_ext text;
        keep int := public.lockleaf_cfg_int('max_versions_per_document', 20); pruned text[] := '{}'; r record;
begin
  select * into d from public.documents where id = p_document_id and user_id = uid and deleted_at is null for update;
  if not found then raise exception 'File not found' using hint = 'LL_NOT_FOUND'; end if;
  if split_part(p_new_path, '/', 1) <> uid::text or split_part(p_new_path, '/', 2) in ('vault', 'transfers') or p_new_path = d.storage_path then
    raise exception 'invalid storage path' using hint = 'LL_PATH';
  end if;
  if exists (select 1 from public.documents where storage_path = p_new_path)
     or exists (select 1 from public.document_versions where storage_path = p_new_path) then
    raise exception 'invalid storage path' using hint = 'LL_PATH';
  end if;
  actual := public.lockleaf_object_size(p_new_path);
  if actual is null then raise exception 'storage object not found' using hint = 'LL_NO_OBJECT'; end if;
  old_ext := lower(substring(coalesce(d.original_filename, d.name) from '\.([A-Za-z0-9]{1,10})$'));
  new_ext := lower(substring(coalesce(p_original_filename, d.original_filename, d.name) from '\.([A-Za-z0-9]{1,10})$'));
  if new_ext is distinct from old_ext or lower(substring(p_new_path from '\.([A-Za-z0-9]{1,10})$')) is distinct from old_ext then
    raise exception 'A new version must be the same file type (.%)', old_ext using hint = 'LL_VERSION_TYPE';
  end if;
  if p_content_hash is not null and p_content_hash !~ '^[0-9a-f]{64}$' then p_content_hash := null; end if;

  select coalesce(max(version_number), 0) + 1 into v from public.document_versions where document_id = d.id;
  insert into public.document_versions (user_id, document_id, version_number, storage_path, file_size, content_hash,
                                        file_type, original_filename, uploaded_at, note, created_at)
  values (uid, d.id, v, d.storage_path, d.file_size, d.content_hash, d.file_type, d.original_filename,
          coalesce(d.content_updated_at, d.created_at), left(nullif(btrim(p_note), ''), 200), now());

  perform set_config('lockleaf.audit_action', 'version_added', true);
  perform set_config('lockleaf.audit_details', jsonb_build_object('version', v + 1)::text, true);
  update public.documents set storage_path = p_new_path, file_size = actual, content_hash = p_content_hash,
         file_type = coalesce(nullif(p_file_type, ''), d.file_type),
         original_filename = coalesce(nullif(p_original_filename, ''), d.original_filename),
         content_updated_at = now(), updated_at = now(), integrity_status = null, integrity_checked_at = null,
         text_status = null, page_count = null
   where id = d.id;
  perform set_config('lockleaf.audit_action', '', true);
  perform set_config('lockleaf.audit_details', '', true);
  delete from public.document_pages where document_id = d.id;

  for r in select id, storage_path from public.document_versions where document_id = d.id
            order by version_number desc offset greatest(keep, 1) loop
    pruned := pruned || r.storage_path;
    delete from public.document_versions where id = r.id;
  end loop;
  return jsonb_build_object('current_version', v + 1, 'archived_version', v, 'pruned_paths', to_jsonb(pruned));
end $$;

create or replace function public.restore_document_version(p_version_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); ver public.document_versions; d public.documents; n int;
begin
  select * into ver from public.document_versions where id = p_version_id and user_id = uid;
  if not found then raise exception 'Version not found' using hint = 'LL_NOT_FOUND'; end if;
  select * into d from public.documents where id = ver.document_id and user_id = uid and deleted_at is null for update;
  if not found then raise exception 'Restore the file from the recycle bin first' using hint = 'LL_NOT_FOUND'; end if;
  if public.lockleaf_object_size(ver.storage_path) is null then
    raise exception 'The stored copy of this version is missing' using hint = 'LL_NO_OBJECT';
  end if;
  -- Free the selected version row first (its object becomes the live file), then archive the current file.
  perform set_config('lockleaf.keep_path', ver.storage_path, true);
  delete from public.document_versions where id = ver.id;
  perform set_config('lockleaf.keep_path', '', true);
  select coalesce(max(version_number), 0) + 1 into n from public.document_versions where document_id = d.id;
  n := greatest(n, ver.version_number + 1);
  insert into public.document_versions (user_id, document_id, version_number, storage_path, file_size, content_hash,
                                        file_type, original_filename, uploaded_at, note, created_at)
  values (uid, d.id, n, d.storage_path, d.file_size, d.content_hash, d.file_type, d.original_filename,
          coalesce(d.content_updated_at, d.created_at), 'Saved before restoring version ' || ver.version_number, now());
  perform set_config('lockleaf.audit_action', 'version_restored', true);
  perform set_config('lockleaf.audit_details', jsonb_build_object('version', ver.version_number)::text, true);
  update public.documents set storage_path = ver.storage_path, file_size = ver.file_size, content_hash = ver.content_hash,
         file_type = coalesce(ver.file_type, d.file_type), original_filename = coalesce(ver.original_filename, d.original_filename),
         content_updated_at = coalesce(ver.uploaded_at, ver.created_at), updated_at = now(),
         integrity_status = null, integrity_checked_at = null, text_status = null, page_count = null
   where id = d.id;
  perform set_config('lockleaf.audit_action', '', true);
  perform set_config('lockleaf.audit_details', '', true);
  delete from public.document_pages where document_id = d.id;
  return jsonb_build_object('restored_version', ver.version_number, 'archived_as', n);
end $$;

create or replace function public.delete_document_version(p_version_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); ver public.document_versions;
begin
  delete from public.document_versions where id = p_version_id and user_id = uid returning * into ver;
  if not found then raise exception 'Version not found' using hint = 'LL_NOT_FOUND'; end if;
  return jsonb_build_object('deleted_version', ver.version_number, 'path', ver.storage_path);
end $$;

-- ---------------------------------------------------------------- PDF annotations
create table if not exists public.pdf_annotations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  document_id uuid not null references public.documents(id) on delete cascade,
  page_number int not null check (page_number between 1 and 100000),
  kind text not null check (kind in ('highlight', 'comment', 'note', 'bookmark')),
  rects jsonb not null default '[]'::jsonb check (jsonb_typeof(rects) = 'array' and jsonb_array_length(rects) <= 200),
  color text not null default '#F2C14E' check (color ~ '^#[0-9A-Fa-f]{6}$'),
  quote text check (quote is null or length(quote) <= 5000),
  body text check (body is null or length(body) <= 5000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists pdf_annotations_doc_idx on public.pdf_annotations (document_id, page_number);
create index if not exists pdf_annotations_user_idx on public.pdf_annotations (user_id);
alter table public.pdf_annotations enable row level security;
drop policy if exists "own annotations" on public.pdf_annotations;
create policy "own annotations" on public.pdf_annotations for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()) and exists (select 1 from public.documents d where d.id = document_id and d.user_id = (select auth.uid())));
revoke all on public.pdf_annotations from anon, authenticated;
grant select, insert, update, delete on public.pdf_annotations to authenticated;
create or replace function public.lockleaf_touch_updated_at()
returns trigger language plpgsql as $$ begin new.updated_at := now(); return new; end $$;
drop trigger if exists pdf_annotations_touch on public.pdf_annotations;
create trigger pdf_annotations_touch before update on public.pdf_annotations
  for each row execute function public.lockleaf_touch_updated_at();

-- ---------------------------------------------------------------- full-text document index
create table if not exists public.document_pages (
  document_id uuid not null references public.documents(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  page_number int not null check (page_number between 1 and 100000),
  content text not null check (length(content) <= 200000),
  tsv tsvector generated always as (to_tsvector('simple', content)) stored,
  primary key (document_id, page_number)
);
create index if not exists document_pages_tsv_idx on public.document_pages using gin (tsv);
create index if not exists document_pages_user_idx on public.document_pages (user_id);
alter table public.document_pages enable row level security;
drop policy if exists "own document pages" on public.document_pages;
create policy "own document pages" on public.document_pages for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.document_pages from anon, authenticated;
grant select on public.document_pages to authenticated;

create or replace function public.save_document_text(p_document_id uuid, p_pages text[], p_page_count int default null, p_method text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); total bigint := 0; i int; t text; saved int := 0;
begin
  if not exists (select 1 from public.documents where id = p_document_id and user_id = uid and deleted_at is null) then
    raise exception 'File not found' using hint = 'LL_NOT_FOUND';
  end if;
  if p_pages is null then p_pages := '{}'; end if;
  if cardinality(p_pages) > 3000 then raise exception 'Too many pages to index' using hint = 'LL_LIMIT'; end if;
  delete from public.document_pages where document_id = p_document_id;
  for i in 1 .. coalesce(cardinality(p_pages), 0) loop
    t := btrim(regexp_replace(coalesce(p_pages[i], ''), '[\u0001-\u0008\u000B\u000C\u000E-\u001F]', ' ', 'g'));
    continue when t = '';
    t := left(t, 200000);
    total := total + length(t);
    exit when total > 5000000;
    insert into public.document_pages (document_id, user_id, page_number, content) values (p_document_id, uid, i, t);
    saved := saved + 1;
  end loop;
  update public.documents set text_status = case when saved > 0 then 'indexed' else 'empty' end,
         page_count = coalesce(p_page_count, nullif(cardinality(p_pages), 0))
   where id = p_document_id;
  return jsonb_build_object('pages_indexed', saved, 'status', case when saved > 0 then 'indexed' else 'empty' end, 'method', p_method);
end $$;

create or replace function public.lockleaf_tsquery(p_query text)
returns tsquery language sql immutable as $$
  select case when count(*) = 0 then null else to_tsquery('simple', string_agg(w || ':*', ' & ')) end
    from (select w from unnest(regexp_split_to_array(lower(coalesce(p_query, '')), '[^[:alnum:]]+')) w where w <> '' limit 8) s
$$;

create or replace function public.search_document_text(p_query text, p_limit int default 20, p_offset int default 0)
returns table (document_id uuid, name text, file_extension text, category text, folder_id uuid,
               page_number int, snippet text, rank real, total bigint)
language plpgsql stable security invoker set search_path = public as $$
declare q tsquery := public.lockleaf_tsquery(p_query);
begin
  if q is null then return; end if;
  return query
  select p.document_id, d.name, d.file_extension, d.category, d.folder_id, p.page_number,
         ts_headline('simple', p.content, q, 'StartSel="⟦", StopSel="⟧", MaxWords=28, MinWords=10, ShortWord=2, MaxFragments=2, FragmentDelimiter=" … "'),
         ts_rank(p.tsv, q), count(*) over ()
    from public.document_pages p
    join public.documents d on d.id = p.document_id and d.deleted_at is null
   where p.tsv @@ q
   order by ts_rank(p.tsv, q) desc, d.name, p.page_number
   limit least(greatest(coalesce(p_limit, 20), 1), 100) offset greatest(coalesce(p_offset, 0), 0);
end $$;

-- ---------------------------------------------------------------- apply classification (only on explicit approval)
create or replace function public.apply_classification(p_document_id uuid, p_category text default null, p_tag_names text[] default null,
  p_folder_id uuid default null, p_new_folder_name text default null, p_collection_id uuid default null, p_description text default null)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare uid uuid := public.lockleaf_uid(); d public.documents; target uuid := p_folder_id; tname text; tid uuid; tags_added int := 0; moved boolean := false;
begin
  select * into d from public.documents where id = p_document_id and deleted_at is null;
  if not found then raise exception 'File not found' using hint = 'LL_NOT_FOUND'; end if;
  if p_category is not null and p_category not in ('education', 'finance', 'personal', 'career', 'legal', 'business', 'invoices', 'reports', 'certificates', 'other') then
    raise exception 'Unknown category' using hint = 'LL_CATEGORY';
  end if;
  update public.documents set doc_category = coalesce(p_category, doc_category),
         description = coalesce(left(nullif(btrim(p_description), ''), 2000), description),
         classification = coalesce(classification, '{}'::jsonb) || jsonb_build_object('status', 'applied', 'applied_at', now())
   where id = d.id;
  if p_tag_names is not null then
    foreach tname in array p_tag_names[1:12] loop
      tname := left(btrim(tname), 40);
      continue when tname is null or tname = '';
      insert into public.tags (user_id, name) values (uid, tname) on conflict (user_id, lower(btrim(name))) do nothing;
      select id into tid from public.tags where user_id = uid and lower(btrim(name)) = lower(tname);
      insert into public.document_tags (document_id, tag_id, user_id) values (d.id, tid, uid) on conflict do nothing;
      tags_added := tags_added + 1;
    end loop;
  end if;
  if p_new_folder_name is not null and btrim(p_new_folder_name) <> '' then
    select id into target from public.folders where parent_id is null and deleted_at is null and lower(name) = lower(btrim(p_new_folder_name)) limit 1;
    if target is null then
      insert into public.folders (user_id, name, parent_id) values (uid, left(btrim(p_new_folder_name), 120), null) returning id into target;
    end if;
  end if;
  if target is not null and target is distinct from d.folder_id then
    update public.documents set folder_id = target, updated_at = now() where id = d.id;
    moved := true;
  end if;
  if p_collection_id is not null then
    insert into public.collection_items (collection_id, document_id, user_id) values (p_collection_id, d.id, uid) on conflict do nothing;
  end if;
  return jsonb_build_object('tags', tags_added, 'moved', moved, 'folder_id', target);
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
do $$ declare f text; begin
  foreach f in array array['add_document_version(uuid,text,text,text,text,text)', 'restore_document_version(uuid)',
    'delete_document_version(uuid)', 'save_document_text(uuid,text[],integer,text)', 'search_document_text(text,integer,integer)',
    'apply_classification(uuid,text,text[],uuid,text,uuid,text)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- Ask PostgREST to pick up the new tables and functions straight away.
notify pgrst, 'reload schema';
