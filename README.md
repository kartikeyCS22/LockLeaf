# LockLeaf 3.1
A private document workspace built with plain HTML, CSS and JavaScript on Supabase (Auth, Postgres with row-level security, Storage, Edge Functions). No build step.

## What changed in 3.1 (Part 4)
- **Account-to-account transfers and share links work on projects that use Supabase's publishable (`sb_publishable_…`) and secret keys.** The browser now calls the two Edge Functions with exactly the headers the platform accepts. Before, share pages sent the publishable key as a Bearer token, which Supabase refuses with "Invalid JWT" for any visitor without a LockLeaf session (any other browser or device). Both functions now read the service key from `SUPABASE_SECRET_KEYS` first, so they keep working after the legacy keys are disabled, and they answer with a clear "misconfigured" status instead of failing to start. **Redeploy both functions.**
- **Settings → Sharing services** checks both Edge Functions end to end and says exactly what to fix (not deployed, "Verify JWT" still on, secret key missing, migrations missing).
- Accepting a transfer can't be started twice from one tab, retries on an expired token, explains every outcome, and then shows the transfer in History with links to the received files.
- **Change password** asks for the current password (checked by Supabase Auth), the new password and a confirmation, with show/hide buttons. The email reset link is unchanged.
- **Private Vault recovery** (migration 010): a recovery key plus a time-limited, single-use link sent to your registered email let you set a new vault passphrase. The vault stays end-to-end encrypted and no file is re-encrypted or deleted.
- Documents fit the screen on phones and tablets (main viewer, share page and vault previews no longer open zoomed in), inputs no longer trigger iOS zoom, and the layout was reviewed at phone, tablet and desktop widths. Page, dialog, drawer, toast and sign-in transitions respect reduced-motion settings.

What 3.0 adds on top of 2.3: smart collections, tags and descriptions, duplicate detection by SHA-256, search with filters, storage insights from real usage, bulk actions, a Security Centre with session sign-out, a Private Vault encrypted in the browser, share links with password, expiry, download permission and access log, file integrity checks, version history, PDF tools, PDF annotations, search inside documents (with optional OCR), document comparison, local smart classification, account-to-account transfers, a single notification system and a redesigned interface.

## New installation
1. **Create a Supabase project.** Authentication → Providers → Email: enable it and keep "Confirm email" on. Authentication → URL Configuration: set the Site URL and add your site's URLs (for example `http://127.0.0.1:5500/*` and `https://your-site.example/*`) to Redirect URLs.
2. **SQL Editor**, in this order:
   1. the **SQL setup** script below (base tables, the private `vault-documents` bucket and its policies)
   2. `supabase/migrations/003_grants.sql`
   3. `002_multiformat.sql`, `004_atomic_quota.sql`, `005_activity_audit.sql`
   4. `006_platform_core.sql`, `007_security.sql`, `008_document_workspace.sql`, `009_transfers.sql`, `010_vault_recovery.sql`
3. **Deploy the two Edge Functions** with "Verify JWT" turned off (see *Edge Functions* below). Account-to-account transfers and share links do not work without them. Then open **Settings → Sharing services → Run check**: both should say *Working*.
4. **Credentials.** Project Settings → API: put the Project URL and the anon / publishable key in `js/config.js`. Never put the `service_role` or secret key in any frontend file.
   Authentication → URL Configuration must list your site with a wildcard that also covers query strings, for example `https://your-site.example/**`: Private Vault recovery emails link to `dashboard.html?vault_recovery=…`, and Supabase sends people to the Site URL instead if a link is not allowed.
5. **Run locally.** Serve the folder over http, for example `npm run serve` or VS Code Live Server. Opening the files directly (file://) does not work.
6. **Deploy.** Upload the folder to any static host (Netlify, Vercel, Cloudflare Pages, GitHub Pages) and add the live URL to Redirect URLs.

## Upgrading from 3.0 to 3.1
1. Run `supabase/migrations/010_vault_recovery.sql` in the SQL Editor (additive; safe to re-run).
2. **Redeploy both Edge Functions** from this version (`supabase functions deploy transfer-accept --no-verify-jwt` and the same for `share-access`, or paste the files in `supabase/dashboard-paste/`). In the dashboard, open each function's *Details* and make sure **Verify JWT is off**.
3. Deploy the `LockLeaf/` folder.
4. Sign in and run **Settings → Sharing services → Run check**. Then send a file between two accounts and open a share link in a private window or on another device.
5. People who already have a Private Vault should set up a recovery key (Settings → Private Vault, or the banner in the vault). Vaults without one cannot be recovered, by design.

## Upgrading from 2.x
1. **Back up the database first** (Database → Backups, or export your tables). The 3.0 migrations only add tables, columns, functions and policies; they do not delete rows or storage objects.
2. Keep your own `js/config.js` values (it already holds your project URL and publishable key).
3. Make sure 002–005 have been applied, then run `006`, `007`, `008`, `009` and `010` in that order in the SQL Editor. Each file can be re-run safely.
4. Deploy the Edge Functions.
5. Deploy the whole `LockLeaf/` folder, keeping the `js`, `css`, `assets` and `supabase` paths.
6. Test with two accounts on a staging copy before your real users rely on it (checklist in `TESTING.md`).

Existing documents get the new columns with empty values. Their integrity shows as *not checked* until the file is verified (row menu → Verify integrity), and old files are indexed for search inside documents when you open them or choose *Index text*.

## Edge Functions
Two functions run with the service-role key on Supabase's servers, never in the browser:

| Function | What it does | Caller check |
|---|---|---|
| `transfer-accept` | Copies the files of an accepted transfer into the recipient's storage, verifies each copy's SHA-256 against the original, then completes the transfer | Validates the signed-in user's token with the Auth server and checks that the user is the recipient |
| `share-access` | Checks a share link's token, expiry, revocation, password, download permission and limits, logs the access, and returns a link to the file that expires after 60 seconds | Public by design: the token in the link is the credential |

**Keys.** The functions use the service key the platform provides to every function: `SUPABASE_SECRET_KEYS` (projects on the new publishable/secret keys) and otherwise the legacy `SUPABASE_SERVICE_ROLE_KEY`. You do not set either by hand. If neither works (for example legacy keys were disabled and no secret key exists), the functions answer `misconfigured` and Settings → Sharing services says so.

**Verify JWT must be off for both.** Visitors of a share link have no LockLeaf session, and the platform's legacy check rejects tokens signed with the newer JWT signing keys. Each function checks its caller itself (table above).

**With the Supabase CLI** (from the `LockLeaf` folder):
```bash
supabase login
supabase link --project-ref <your-project-ref>
supabase functions deploy transfer-accept --no-verify-jwt
supabase functions deploy share-access --no-verify-jwt
```
`--no-verify-jwt` matches `supabase/config.toml`. Both functions do their own checks (table above), and this keeps them working with Supabase's newer JWT signing keys. `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided to Edge Functions automatically; you do not set them.

**Without the CLI:** Dashboard → Edge Functions → Deploy a new function → via editor. Create `transfer-accept` and paste `supabase/dashboard-paste/transfer-accept.ts`, then `share-access` with `supabase/dashboard-paste/share-access.ts`. In each function's settings turn **Verify JWT** off. To update an existing function, open it, replace the code with the new file and deploy again.

**Why the browser doesn't use `supabase.functions.invoke`.** supabase-js sends the project key as `Authorization: Bearer …` when nobody is signed in. With a publishable key that is not a JWT, so Supabase refuses the request with *Invalid JWT* before the function runs. `js/edge.js` sends the project key only in the `apikey` header for visitors (and as a Bearer token only if it is a legacy anon JWT), and the user's access token for signed-in calls.

## Optional settings
- **Realtime:** migration 006 adds `notifications` to the `supabase_realtime` publication when it exists, so new transfers and alerts appear instantly. Without Realtime, the app checks every 30 seconds.
- **pg_cron:** if the extension is enabled before you run 009, expired transfers are closed every 15 minutes. Without it, expiry is still enforced: a transfer past its expiry can never be accepted, and its status is updated the next time either person opens their transfers.
- **Limits** live in the `lockleaf_config` table (quota 500 MB, 25 MB per file and per transferred file, 20 files per transfer, transfers expire after 7 days, 20 versions per file, Gmail-only transfer recipients). If you change a limit there, change the matching constant in `js/config.js` and the bucket's file size limit.

## How the security features work
- **Private Vault** encryption happens in the browser. Your passphrase is stretched with PBKDF2-SHA256 (600,000 rounds) to unwrap a vault key; each file gets its own AES-256-GCM key. Supabase stores only encrypted bytes and wrapped keys. LockLeaf cannot open vault files. Vault files cannot be shared, transferred or searched, by design. The vault locks after five minutes without activity and when you leave the page.
- **Private Vault recovery.** When you create a vault (or later, from Settings → Private Vault, with your passphrase) the browser makes a random 160-bit recovery key and wraps the same vault key with it (HKDF-SHA256 → AES-256-GCM). Only that wrapped copy is stored; the recovery key is shown once and never sent anywhere. *Forgot Private Vault password?* creates a recovery request (random token, stored as SHA-256, valid 30 minutes, single use, newest request only, 5 per hour) and asks Supabase Auth to email a sign-in link to your registered address. Opening it signs you in; the database accepts the request only if the session was created from an email link after the request (the `amr` claim Supabase Auth writes into the token). You then enter the recovery key and a new passphrase: the browser unwraps the vault key, wraps it again with the new passphrase and a fresh recovery key, and `complete_vault_recovery` saves both and uses up the request in one transaction. Files are not re-encrypted, moved or deleted. Without the recovery key nobody, including LockLeaf, can reset the passphrase.
- **Changing your password** needs the current one. It is checked by Supabase Auth with a separate password sign-in that is ended straight after, and the new password is saved for your current session so this device stays signed in. If Supabase's *Secure password change* setting asks for a recent sign-in, the fresh verified session is used instead. You can also sign out your other devices at the same time. Passwords go only to Supabase Auth and are never stored or logged by LockLeaf.
- **Regular files** are stored in a private bucket protected by row-level security and storage policies. They are not end-to-end encrypted; Supabase encrypts its storage at rest.
- **Share links** are random 192-bit tokens. Only a SHA-256 hash of the token is stored, passwords are stored with bcrypt, and ten wrong passwords in 15 minutes lock the link for a while. The token travels in the URL fragment (`share.html#...`), so it is not sent to your web host's logs.
- **Sessions:** the Security Centre lists your sessions by reading Supabase Auth's `auth.sessions` table through a database function. Signing one out deletes that session, so it can no longer refresh, and LockLeaf's sensitive database actions refuse it straight away. A page already open on that device signs itself out at its next session check (every 30 seconds), and in any case when its access token expires (one hour by default). If your project's database role cannot read `auth.sessions`, the Security Centre says so and offers *Sign out all other sessions*, which Supabase Auth handles itself.
- **Transfers:** the server reads the sender from the signed-in session, finds the recipient by registered email, checks the 25 MB limit against the real stored object, and reserves the recipient's quota while copying. Nothing appears in the recipient's library until they accept, and each copy must match the original's SHA-256.
- **Smart classification** runs entirely in the browser with fixed rules (no AI service and no network calls). Suggestions are only applied when you approve them, and you can turn it off in Settings.
- **OCR** (optional, for scanned PDFs) downloads the Tesseract engine and English language data from a public CDN the first time you use it. The page images are processed on your device and are not uploaded.

## Known limitations
- Office documents (DOCX, XLSX, PPTX) are indexed for search and can be compared, but they are not previewed in the browser.
- Uploads use a single request per file; Supabase's free plan allows files up to 50 MB, and LockLeaf caps files at 25 MB.
- Storage objects left behind by failed or cancelled operations are queued in `storage_cleanup_queue` and removed by the owner's browser the next time they open LockLeaf. There is no server-side cleanup job.
- The account deletion request is recorded for an administrator to act on; LockLeaf does not delete the Auth user by itself.
- Transfers only go to people who already have a confirmed LockLeaf account with that Gmail address. There is no invitation email.
- Vault recovery emails are sent by Supabase Auth as its *Magic Link* email (you can reword that template under Authentication → Emails). Supabase's built-in email sender allows only a few emails per hour; set up custom SMTP for production.
- A Private Vault created before 3.1 has no recovery key until you add one while you still know the passphrase.

## SQL setup
Base schema from LockLeaf 2.x. New installations run this first; existing projects already have it.
```sql
create extension if not exists pgcrypto;

create table profiles (id uuid primary key references auth.users on delete cascade, full_name text, avatar_url text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create table folders (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users on delete cascade,
  name text not null check (length(trim(name)) between 1 and 120), parent_id uuid references folders(id) on delete restrict,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz,
  check (parent_id is distinct from id));
create table documents (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users on delete cascade,
  folder_id uuid references folders(id) on delete set null, name text not null check (length(trim(name)) between 1 and 200),
  original_filename text, storage_path text not null unique, file_type text not null default 'application/octet-stream',
  file_size bigint not null check (file_size > 0 and file_size <= 26214400),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), last_accessed_at timestamptz, deleted_at timestamptz);
create table favorites (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users on delete cascade,
  document_id uuid not null references documents(id) on delete cascade, created_at timestamptz not null default now(), unique (user_id, document_id));
create table recent_activity (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users on delete cascade,
  document_id uuid not null references documents(id) on delete cascade, last_accessed_at timestamptz not null default now(), unique (user_id, document_id));
create table audit_logs (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users on delete cascade,
  document_id uuid references documents(id) on delete set null, action text not null, details jsonb not null default '{}', created_at timestamptz not null default now());
create table document_versions (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users on delete cascade,
  document_id uuid not null references documents(id) on delete cascade, version_number int not null, storage_path text not null, file_size bigint,
  created_at timestamptz not null default now(), unique (document_id, version_number));
create table share_links (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users on delete cascade,
  document_id uuid not null references documents(id) on delete cascade, token_hash text not null unique, expires_at timestamptz not null,
  password_hash text, revoked_at timestamptz, created_at timestamptz not null default now());

create index on folders (user_id, parent_id);
create index on documents (user_id, folder_id) where deleted_at is null;
create index on documents (user_id, deleted_at);
create index on documents (user_id, last_accessed_at desc);
create index on documents (user_id, lower(name));
create index on favorites (user_id);
create index on audit_logs (user_id, created_at desc);

-- Profile on signup
create function handle_new_user() returns trigger language plpgsql security definer set search_path = public as $$
begin insert into profiles (id, full_name) values (new.id, new.raw_user_meta_data->>'full_name') on conflict do nothing; return new; end $$;
create trigger on_auth_user_created after insert on auth.users for each row execute function handle_new_user();

-- Block cross-user parents and circular folder trees
create function check_folder_parent() returns trigger language plpgsql as $$
declare cur uuid; owner uuid;
begin
  if new.parent_id is null then return new; end if;
  select user_id into owner from folders where id = new.parent_id;
  if owner is distinct from new.user_id then raise exception 'invalid parent folder'; end if;
  cur := new.parent_id;
  while cur is not null loop
    if cur = new.id then raise exception 'circular folder hierarchy'; end if;
    select parent_id into cur from folders where id = cur;
  end loop;
  return new;
end $$;
create trigger folders_parent_check before insert or update of parent_id on folders for each row execute function check_folder_parent();

-- Row Level Security
alter table profiles enable row level security;
create policy "own profile read" on profiles for select to authenticated using (id = auth.uid());
create policy "own profile update" on profiles for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

alter table folders enable row level security;
create policy "own folders" on folders for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

alter table documents enable row level security;
create policy "own documents" on documents for all to authenticated using (user_id = auth.uid())
  with check (user_id = auth.uid() and (folder_id is null or exists (select 1 from folders f where f.id = folder_id and f.user_id = auth.uid())));

do $$ declare t text; begin
  foreach t in array array['favorites','recent_activity','document_versions','share_links'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy "own rows" on %I for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid() and exists (select 1 from documents d where d.id = document_id and d.user_id = auth.uid()))', t);
  end loop;
end $$;

alter table audit_logs enable row level security;  -- append-only for users
create policy "own logs read" on audit_logs for select to authenticated using (user_id = auth.uid());
create policy "own logs insert" on audit_logs for insert to authenticated with check (user_id = auth.uid());

-- Private storage bucket and ownership policies (first path segment must be the user's id)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('vault-documents', 'vault-documents', false, 26214400, null) on conflict (id) do nothing;
create policy "vault read"   on storage.objects for select to authenticated using (bucket_id = 'vault-documents' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "vault insert" on storage.objects for insert to authenticated with check (bucket_id = 'vault-documents' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "vault update" on storage.objects for update to authenticated using (bucket_id = 'vault-documents' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "vault delete" on storage.objects for delete to authenticated using (bucket_id = 'vault-documents' and (storage.foldername(name))[1] = auth.uid()::text);
```

## Supported file types
Documents (pdf, doc, docx, txt, rtf, odt), spreadsheets (xls, xlsx, csv, ods), presentations (ppt, pptx, ppsx, odp), images (png, jpg, jpeg, webp, gif, svg), archives (zip, rar, 7z), audio (mp3, wav, aac, ogg, m4a), video (mp4, webm, mov, mkv) and code/data (json, xml, html, css, js, py, java, sql, md, log and more). The allowlist is `TYPES` in `js/files.js` and `allowed_extensions()` in migration 002; keep them in step. Storage paths are `user_id/folder_id/file_id.ext`, never built from the user's filename.

## Table privileges
If you see "permission denied for table …", run `supabase/migrations/003_grants.sql` again. New Supabase projects may not grant access to tables created in the SQL Editor; RLS alone is not enough.

## Project layout
```
index.html, login.html, signup.html, dashboard.html, share.html
css/            style.css (app), auth.css (sign-in pages)
js/             app shell, router, uploads, file list, actions, PDF viewer, config, edge.js (Edge Function calls)
js/views/       one module per page (overview, files, transfers, vault, security, …)
js/lib/         classifier, diff, text extraction, vault crypto, PDF operations, fit-to-screen PDF reader, lazy loaders
supabase/       migrations 002–010, Edge Functions, config.toml, dashboard-paste copies
tests/          automated test suites and the local test stack (see TESTING.md)
```

## Checks
- `npm run test:validation` runs the original file-validation tests (no setup needed).
- `TESTING.md` lists every automated check, what it covers, its result, and what has not been tested on a hosted Supabase project.
