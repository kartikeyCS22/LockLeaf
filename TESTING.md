# LockLeaf testing report

## LockLeaf 3.1 (Part 4)
**Status: every automated suite passes on the local stand-in for Supabase, in two key modes (below). Not yet run on your hosted project** — the sandbox cannot reach it, so do the *Before production* checks at the end of this file, including the new 3.1 items.

### What was wrong, and how it was confirmed
| Problem | Cause found | Fix | How it was confirmed |
|---|---|---|---|
| Share links failed when opened in another browser or device | Your `js/config.js` uses a publishable key (`sb_publishable_…`). When nobody is signed in, supabase-js 2.45.4 sends that key as `Authorization: Bearer …`, and Supabase's Edge Functions gateway refuses non-JWT Bearer values with *Invalid JWT* before the function runs (Supabase docs: *Migrating to publishable and secret API keys*). The owner testing in their own signed-in browser sends a user token instead, so it seemed to work there. | `js/edge.js` calls the functions with the project key in `apikey` only (Bearer only for legacy JWT keys) | The test gateway now imitates that platform rule. `part4.edge.test.mjs` shows supabase-js `functions.invoke` from a visitor getting *401 Invalid JWT*, and the new call working |
| Accepting a transfer failed for the recipient | The functions read only the legacy `SUPABASE_SERVICE_ROLE_KEY`; projects on the new keys get `SUPABASE_SECRET_KEYS`, and the legacy key stops working once legacy keys are disabled. A missing key made the function fail to boot, which a browser sees only as a network/CORS error, and a refused key surfaced as "Your session has expired". | Key resolution (`resolveServiceKey`) prefers `SUPABASE_SECRET_KEYS`; no key → clear `misconfigured` answer; refused key told apart from an expired session; client retries once after refreshing the session; Settings → Sharing services diagnoses deployment problems | Unit checks of key resolution; both dashboard-paste builds run under a Deno shim with `SUPABASE_SECRET_KEYS` and answer *ready*; e2e acceptance in both key modes |
| PDFs opened zoomed in on phones and tablets | The viewer drew pages at a fixed 125 % (an A4 page is about 744 px wide); share and vault previews used an `<iframe>`, which phones render badly or not at all | Pages fit the screen by default and re-fit on rotation; share page and vault use a pdf.js reader that fits the width | e2e measures page width against the screen at 375/390 px |
| Row buttons covered file names on phones | The desktop `width: 1%` on the actions cell squeezed it to 1 px in the mobile card layout | Reset on phones | Measured, then screenshots |
| iOS zoomed the page when a field got focus | Inputs were 14.4 px | 16 px on touch screens and tablets | e2e checks computed font size |

### Key modes
`./run-all.sh` runs every suite twice: **legacy** (the project key is an anon JWT, as before) and **publishable** (the project key is `sb_publishable_…`, functions get `SUPABASE_SECRET_KEYS`, and the gateway refuses non-JWT Bearer tokens on Edge Functions like Supabase does). The gateway also sends Supabase Auth's magic-link e-mails to a local mailbox so vault recovery can be tested end to end, and records the `amr` sign-in method in access tokens as Supabase Auth does.

### Results (final run)
| Suite | File | Legacy anon key | Publishable key |
|---|---|---|---|
| Migrations (base, 002–005, 006–010, then 006–010 again) | `suites/migrate.mjs` | PASS | (same database) |
| Database and security rules (3.0) | `suites/sql.test.mjs` | **92 / 92** | (same) |
| Vault recovery database rules (new) | `suites/part4.sql.test.mjs` | **19 / 19** | (same) |
| Browser-side logic | `suites/unit.test.mjs` | **38 / 38** | (same) |
| API smoke test | `suites/smoke.mjs` | **31 / 31** | **31 / 31** |
| Edge Function failure handling (3.0) | `suites/edge.test.mjs` | **15 / 15** | **15 / 15** |
| Edge Function keys, health checks, headers (new) | `suites/part4.edge.test.mjs` | **10 / 10** | **11 / 11** |
| End to end through the interface (3.0) | `suites/e2e.test.mjs` | **41 / 41** | **41 / 41** |
| End to end, Part 4 (new) | `suites/part4.e2e.mjs` | **29 / 29** | **29 / 29** |

The full 3.0 interface suite also re-checked all 23 views at 375, 768 and 1440 px (no horizontal overflow, no unnamed controls, no error states, no console errors) and in the dark theme, in both key modes. Run everything with `cd tests && ./run-all.sh` (about 25 minutes).

### New suites
- `suites/part4.sql.test.mjs` (19): recovery key storage and RLS; requests invisible to browsers; anonymous callers refused; no link without a recovery key; token stored as SHA-256 only, 30-minute expiry; a password session is not enough, nor an e-mail session from before the request; `otp` and `magiclink` sessions accepted; wrong token or another account's request refused; completion re-wraps the vault key, replaces the recovery key and uses up the link atomically; used, expired and superseded links refused; a new recovery key cancels a waiting link; 5 requests per hour; security log and notification.
- `suites/part4.edge.test.mjs` (10 legacy / 11 publishable): key resolution order and fallbacks; "misconfigured" instead of a boot failure; refused service key reported as such; CORS headers; health checks of both functions; anonymous share-link call with the key in `apikey`; the *Invalid JWT* root cause (publishable mode); 401 with LockLeaf's own status vs a platform refusal; 404 for a function that is not deployed.
- `suites/part4.e2e.mjs` (29, through the real interface, separate browser contexts per person and per device): send → badge → accept with a second click attempted while copying → History with "Open" links → files in *Received files* → received PDF fits a 390 px screen → repeat acceptance makes no copy → a third account is refused; share link opened by a phone-sized visitor in another browser with the PDF fitted to 375 px and the view logged; expired and damaged links; password form (three fields, show/hide, inline validation, wrong current password refused with the old password still valid, change succeeds and the device stays signed in, event logged); the e-mail reset option still works; Settings → Sharing services reports both functions working; vault created with a recovery key that must be confirmed; a file encrypted; *Forgot Private Vault password?* e-mails a link; on another device a wrong recovery key changes nothing and the address bar is cleaned of tokens; the right key sets a new passphrase, the old file still decrypts and a new recovery key is issued; old passphrase refused, new accepted; the link can't be reused; Settings shows the new key; no horizontal overflow on six views at 375/768/1024/1440 px; 16 px inputs on phones; reduced motion turns animations off; no console errors.
- The existing suites were kept. Changes to them: `smoke.mjs` calls share-access the way the app now does; `e2e.test.mjs` clicks the submit button by class (password fields now have a show/hide button), confirms the new recovery-key dialog, and waits for smooth scrolling to stop before clicking a result.

### Not tested in 3.1
| Area | Why |
|---|---|
| Your hosted project, its deployed functions and its real Auth e-mails | No access from the sandbox |
| Supabase's real "Verify JWT" behaviour with your keys | Imitated from Supabase's documentation; Settings → Sharing services checks the real thing on your project |
| Safari/iOS and Firefox, physical phones and tablets | Headless Chrome with phone and tablet viewports and touch emulation only |

---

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
For 3.1, on a staging copy first:
1. Run `010_vault_recovery.sql`.
2. Redeploy `transfer-accept` and `share-access` from this version with **Verify JWT off**, then run **Settings → Sharing services → Run check**.
3. Open a share link in a private window and on a phone that is not signed in to LockLeaf.
4. Send a file between two accounts and accept it.
5. Change a password with a wrong and then the right current password; request the e-mail reset link.
6. Create a vault (or add a recovery key to an existing one), use *Forgot Private Vault password?*, open the e-mail on another device and reset the passphrase with the recovery key. Check that your Redirect URLs allow `dashboard.html?vault_recovery=…` (use a `/**` wildcard).

For 3.0, on a staging copy of your project first, then on the real one after a backup:
1. Run migrations 006–009 in the SQL Editor and confirm each finishes without errors.
2. Deploy `transfer-accept` and `share-access` (README, *Edge Functions*).
3. With two real accounts, repeat the main flows: upload, tag, search inside a PDF, version restore, share link with password (open it in a private window), vault set-up and unlock, send a file between the accounts and accept it, reject one, cancel one.
4. Try sending a file just over 25 MB and confirm the exact error.
5. In the Security Centre, sign in on a second browser, sign that session out from the first, and confirm the second browser is signed out within a minute.
6. Open the dashboard on a phone and in Safari or Firefox.
7. Optionally enable pg_cron and check that the `lockleaf-expire-transfers` job appears.
