# LockLeaf 3.0 testing report

**Status: not yet verified on a hosted Supabase project.** Every automated check below passed on a local stand-in for Supabase. The same checks have not been run on your real project, and the Edge Functions have not been deployed anywhere. Treat 3.0 as ready for a staging trial, not for production, until the *Before production* list at the end is done.

## Where the tests ran
All tests ran in an isolated sandbox. None of them touched your Supabase project or its data.

| Part | What was used | How close to real Supabase |
|---|---|---|
| Database | PostgreSQL 16 with Supabase's role layout (`postgres` as non-superuser owner with BYPASSRLS, `authenticated`, `anon`, `service_role`) and stand-ins for the `auth` and `storage` schemas | Real Postgres, real RLS, real migrations. The `auth`/`storage` tables are simplified copies |
| API | A local gateway written for testing (`tests/gateway.mjs`) that imitates PostgREST, GoTrue, Storage, Edge Functions and Realtime for the calls LockLeaf makes | Imitation. Real PostgREST, GoTrue and Storage may differ in details |
| Edge Functions | The shared function code (`supabase/functions/_shared/*.js`) run in Node with supabase-js, behind the gateway | Same logic; not run on Deno or Supabase's edge runtime |
| Browser | Headless Chrome (Chromium) at 375, 768 and 1440 px, light and dark themes | Real browser engine; no Safari, Firefox or physical phones |

## Results

| Suite | File | Result |
|---|---|---|
| Migrations (2.x base, 002–005, then 006–009, then 006–009 again) | `tests/suites/migrate.mjs` | PASS |
| Database and security rules | `tests/suites/sql.test.mjs` | **92 / 92 PASS** |
| API smoke test with supabase-js (on a freshly seeded database) | `tests/suites/smoke.mjs` | **31 / 31 PASS** |
| Edge Function logic (transfer copy and verification, share access) | `tests/suites/edge.test.mjs` | **15 / 15 PASS** (also passed on 3 consecutive runs) |
| Browser-side logic (classifier, diff, text extraction, PDF operations, vault crypto, hashing) | `tests/suites/unit.test.mjs` | **38 / 38 PASS** |
| End-to-end through the real interface, two and three accounts | `tests/suites/e2e.test.mjs` | **41 / 41 PASS** |
| Original file-validation tests from 2.x | `supabase/validation.test.mjs` | PASS |

Machine-readable results are in `tests/reports/`. FAIL: none in the final runs. Problems found during testing were fixed and re-tested; the main ones are listed under *Bugs found and fixed*.

### What the suites cover
**Database (92 checks).** Storage paths can't be hijacked or repointed; file sizes come from the stored object, never from the browser; the 25 MB file limit and 500 MB quota (including two uploads racing each other, versions and recycle bin); RLS isolation between accounts for documents, tags, logs, security events, text index and storage objects; internal helper functions not callable from the browser; tags, descriptions, manual and rule-based collections; search filters; real storage analytics; SHA-256 duplicate groups; copy, purge and the storage cleanup queue; clearing activity keeps files and the security log; notifications are read-only except "mark as read"; account deletion request; version add, restore, delete and pruning; annotations; full-text search with page numbers; share links (token returned once, hashes unreadable, password, view-only, download limits, access log, lockout after 10 wrong passwords, revoke, expiry); session listing, revocation and immediate refusal of revoked sessions; vault object rules.

**Transfers (part of the 92, plus 15 Edge checks and 6 browser checks).** Recipient lookup returns only the three exact messages and minimum information; Gmail dots, `+tags` and googlemail.com resolve to one account; unconfirmed accounts are treated as not registered; lookups are rate limited. Server-side size checks with direct API calls (no browser checks involved): 20 MB allowed, exactly 26,214,400 bytes allowed, 26 MB refused with *"File exceeds the 25 MB transfer limit. Please select a smaller file."*, a batch containing one oversized file refused whole; the bucket refuses 26,214,401 bytes with HTTP 413. Ownership, trashed files, duplicates, idempotent sends; browsers can't write transfer tables, read storage paths or call service-only functions; the recipient can't reach the sender's originals before accepting. Reject, cancel, acceptance lease, two simultaneous acceptances (exactly one wins and one copy is made), recipient quota reservation, source file changed or permanently deleted, expiry, stale lease recovery, copy failure with no partial objects left, corrupted copy caught by SHA-256, checksum mismatch failing the transfer and notifying both people, multi-file all-or-nothing, resuming an interrupted acceptance without re-copying, cleanup of leftovers.

**Browser (41 checks).** Sign-in errors and redirects; uploading 8 file types with oversize and blocked types refused; SHA-256 recorded and verified for each upload; text indexing; local classification suggestions that are never applied without approval; bulk tagging; details panel; smart collections; tag search; search inside a PDF opening the right page; highlights and bookmarks saved and reloaded; the full send / notify / accept / reject / cancel flow between accounts including a 25 MB file; PDF merge and rotate; version restore; document comparison; password-protected share link opened by an anonymous visitor, wrong password refused, download logged, revoked link blocked; vault set-up, encrypt, lock, wrong passphrase, unlock, preview, auto-lock on leaving, and a check that the plaintext never reached storage; Security Centre sessions and *sign out other sessions*; activity clearing; recycle bin through to permanent deletion removing the stored object; duplicate detection; storage insights; settings; notifications. Then all 23 views at 3 widths (69 page loads): no horizontal overflow, no unlabelled buttons or links, no error states, no `undefined`/`NaN` text and no console errors; every view in dark theme; Ctrl+K and Escape.

## Not tested or blocked

| Area | Status | Why |
|---|---|---|
| Running the migrations on your hosted Supabase project | BLOCKED | No access to your project from the sandbox, and testing must not touch real user data |
| Real PostgREST, GoTrue and Supabase Storage behaviour | BLOCKED | Same; covered only by the local imitation |
| Edge Functions deployed on Supabase (Deno runtime, `npm:` imports, function secrets) | BLOCKED | Same |
| Whether your project's `postgres` role can read and delete rows in `auth.sessions` (needed for single-session sign-out) | BLOCKED | Depends on the hosted project. If it can't, the Security Centre falls back to *Sign out all other sessions* |
| Realtime delivery on Supabase | NOT TESTED | The 30-second polling fallback was tested |
| pg_cron expiry schedule | NOT TESTED | Expiry enforced at acceptance and on refresh was tested |
| OCR for scanned PDFs (Tesseract.js from jsDelivr) | BLOCKED | The sandbox can't reach the OCR engine's CDN. Scanned PDFs being reported as "no text" (not guessed) was tested |
| Web font loading (Instrument Sans from Google Fonts) | BLOCKED | The sandbox can't reach Google Fonts; screenshots used the fallback font |
| Sign-up confirmation and password reset emails | NOT TESTED | Needs a real mail sender |
| Safari, Firefox, real phones, screen readers | NOT TESTED | Only headless Chrome and automated accessibility-name checks |
| Upload speed and large files over a real network, load testing | NOT TESTED | |

## Bugs found and fixed during testing
- A share-link function failed with an ambiguous column name (would have broken every share link).
- Revoked sessions kept working in an open tab until the token expired; the app now re-checks its session on load and every 30 seconds.
- Two pages re-rendered themselves recursively, so actions ran twice (double dialogs).
- Background indexing of a large, damaged PDF could block the shared PDF viewer; indexing now uses its own worker with a 60-second limit.
- The classifier picked an invoice number as the document year, and repeated tags.
- Count badges showed "0" because a style overrode `hidden`; toasts covered and swallowed clicks on buttons beneath them; a global footer style leaked into card footers; the mobile search box was squeezed and clipped.
- The comparison button could be pressed before the file had loaded.

## Running the tests yourself
The test stack needs Node 20+, PostgreSQL 16 and Chrome. It runs only against a throwaway local database on `127.0.0.1:54322`, which it drops and recreates; never point it at your Supabase project.
```bash
cd tests
npm install                 # also builds cdn/supabase.mjs and the test files in fixtures/
npm run db:start            # creates and starts the local test database
npm run test:migrate && npm run test:sql && npm run test:unit
npm run seed && (npm run gateway &)    # fresh data, then the local API on :54321
npm run test:smoke && npm run test:edge
npm run seed && npm run test:e2e        # restart the gateway after seeding
```
Set `CHROME_PATH` if Chrome is not at `/usr/bin/google-chrome`. `test:smoke` expects a freshly seeded database. Stop the gateway before re-seeding.

## Before production
Do these on a staging copy of your project first, then on the real one after a backup:
1. Run migrations 006–009 in the SQL Editor and confirm each finishes without errors.
2. Deploy `transfer-accept` and `share-access` (README, *Edge Functions*).
3. With two real accounts, repeat the main flows: upload, tag, search inside a PDF, version restore, share link with password (open it in a private window), vault set-up and unlock, send a file between the accounts and accept it, reject one, cancel one.
4. Try sending a file just over 25 MB and confirm the exact error.
5. In the Security Centre, sign in on a second browser, sign that session out from the first, and confirm the second browser is signed out within a minute.
6. Open the dashboard on a phone and in Safari or Firefox.
7. Optionally enable pg_cron and check that the `lockleaf-expire-transfers` job appears.
