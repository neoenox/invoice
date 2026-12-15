# Plan: recover `invoice_lines` lost by migration 0008

Status: plan only. Nothing was run against production. Last update: 2026-12-15.
Current `main` is `30a8f1c` and has migrations `0001` to `0022`.

## 1. What happened

- Deploy run 48217103235, commit `a65fb45` (2026-12-09T02:57:06Z), applied
  migration `0008` to the production D1 database `invoice`
  (`5e070816-aea6-44c9-8393-b4745c79dfbe`).
- The old `0008` does `DROP TABLE invoices`.
- `invoice_lines.invoice_id` is `REFERENCES invoices(id) ON DELETE CASCADE`, so
  all invoice line rows were deleted with the table.
- There is no other backup. D1 Time Travel is the only source of the data.
- The fixed `0008` is already on `main` (commit `8619cdd`). A later deploy
  cannot re-apply the old `0008` from current `main`.

## 2. What Time Travel can do

- Keeps 7 days of history on Workers Free and 30 days on Workers Paid.
  Today (2026-12-15) is inside both windows. On Workers Free, the 7-day
  window for 02:56Z on 2026-12-09 closes around 02:56Z on 2026-12-16.
  Check the plan of the database before that time. On Workers Paid the window
  closes around 2027-01-08.
- Restore is free and always on.
- A restore moves the whole database back to one point in time. It is not a
  merge, and it is not per-table.
- The restore command prints `previous_bookmark`. Keep it: you can undo the
  restore with it. Restores are limited to 10 per database per 10 minutes.
- `time-travel info` only reads. It does not restore. A restore is not a
  retry point: a failed restore gives you no `previous_bookmark`. Stop and
  think before you run it again.

## 3. Target time

Step times from the Actions run logs (UTC):

| Run start | Commit | "Apply D1 migrations" step | Migration applied |
| --- | --- | --- | --- |
| 02:54:35 | `c275203` | 02:55:03 → 02:55:05 | `0007` (per-user data, adds `owner_id`) |
| 02:57:06 | `a65fb45` | 02:57:36 → 02:57:38 | `0008` (the bug) |

So the safe window is 02:55:05Z to 02:57:36Z. D1 Time Travel works by whole
minutes.

**Use 2026-12-09T02:56:00Z.** That is 55 s after `0007` finished and 96 s
before `0008` started. The state at this minute has `owner_id` and all
`invoice_lines` rows.

Still check `d1_migrations` right after the restore (step 7). If `0007` is not
listed, restore again to a later time, for example `02:56:40Z`. That second
restore needs a new `previous_bookmark` of its own.

## 4. Data that a restore deletes

Everything written between the target time and now is gone from D1:

- user accounts created or approved after 02:56Z, and their `role` and
  `status` changes (migrations `0005` and `0006`)
- invoices, customers, items and settings created or changed after 02:56Z.
  This includes changes to existing rows, not only new rows. A count alone
  does not show it. The exported SQL is the record you compare by hand.
- `audit_log` rows after 02:56Z
- `invoice_lines` rows of invoices created after 02:57Z (these invoices exist
  now, but their lines are new data, not lost data). Lines changed on old
  invoices after 02:56Z also revert to the 02:56Z version.
- sessions: users must log in again. Cookies signed with a
  `users.session_version` from `0021` will not match the restored rows.
- `d1_migrations` goes back to the state at 02:56Z, so `0008` to `0022` show
  as pending: 15 migrations, not one.
- tables created after 02:56Z disappear with the restore: `pdf_leases`,
  `pdf_render_log`, `audit_lease`, `login_failures`, `login_failures_per_ip`,
  `signup_attempts`. These are short-lived, but in-flight PDF slots and
  login-failure counts are lost.
- `login_failures` exists again in its old `{ email }` form (migration
  `0015`, changed by `0018`). It is dropped and replaced when `0018` runs.

I cannot count these rows now: `CLOUDFLARE_API_TOKEN` is not in this workspace.
Run steps 2 to 4 to get the numbers before you decide.

## 5. KV is not restored

D1 Time Travel does not touch KV. The namespace is `ASSETS_KV`
(`96eb4094eb144a09b105561637201d94`).

- Issued PDFs sit in KV under `issued/<owner>/<invoice_id>/<hash>.pdf`.
  The key is stored in `invoices.issued_pdf_key` (migration `0012`).
- Logo and stamp images sit in KV under `image/<user_id>/<logo_file|hanko_file>`.
  The file name is stored in `user_settings.logo_file` / `hanko_file`.

After a restore:

- Restored invoices have `issued_pdf_key` = `NULL`. The old issued PDF files
  stay in KV as orphans. They are not referenced, and re-issuing makes a new
  file. The issued proof is lost unless the KV keys are collected by hand
  before the restore (step 4).
- Restored `user_settings` point at the file names of 02:56Z. If the current
  file in KV has a different name, the old name in KV is still used. It may
  no longer exist. Check this before you trust the settings screen.
- New writes after the restore can overwrite KV objects. That cannot be
  undone by a D1 restore. Do not issue PDFs or change images between the
  restore and the first check (step 9) if you want to keep the current KV
  state recoverable.
- The backup script (`scripts/backup.mjs`) covers D1 and KV together. Use it
  in step 4, not only `wrangler d1 export`. A D1-only export leaves KV with
  no copy.

## 6. Migrations `0008` to `0022` after the restore

The next deploy on `main` applies all pending migrations in order:

| Migration | Change | Point to watch |
| --- | --- | --- |
| `0008` (fixed) | Rebuilds `invoices` with `UNIQUE(owner_id, number)`. Copies `invoice_lines` to a backup table, drops `invoices`, copies the lines back. | Safe only if the lines are readable at that moment. It does not create data that is not there. |
| `0009` | Adds `invoices.revision` (default 1). | `ALTER TABLE ADD COLUMN`. Re-running it by hand fails with a duplicate column error. Let wrangler record it. |
| `0010` | Adds `invoice_lines.tax_category` (default `''`). | Existing 0% lines mean "non-taxable". No data rewrite in the migration. |
| `0011` | Rebuilds `audit_log`: adds `entity`, `entity_id`, `prev_hash`, `hash`. Old rows get `entity='invoice'`, `entity_id=NULL`, `hash=''`. | Verification skips rows with empty `hash` and starts the chain at the first non-empty hash. Old rows stay unverifiable. Do not write new hashes by hand. |
| `0012` | Adds `issued_at`, `issued_by`, `issued_hash`, `issued_pdf_key` to `invoices`. | All `NULL` after the restore. See section 5 for KV. |
| `0013` | Creates `pdf_leases` and `pdf_render_log`. | Empty after the restore. In-flight slots are gone. |
| `0014` | Creates `audit_lease`. | Empty after the restore. |
| `0015` | Creates `login_failures` with key `{ email }`. | Replaced by `0018`. |
| `0016` | Adds `audit_log.hash_input`. | New rows store `NULL`, or an id-less input that is later stamped with the real ids. Verification checks `(id, hash_input)`. Never store only `hash_input` without `hash`. |
| `0017` | Adds `items.tax_category` (default `''`). | Same meaning as `0010`. |
| `0018` | Replaces `login_failures` with key `{ email, ip }`. Old rows are dropped on purpose. | Failure counts reset. If the old table is absent, later code fails. Check the table exists after migration. |
| `0019` | Adds `show_net_amount` to `user_settings` and `settings`. | Default 0. |
| `0020` | Creates trigger `users_keep_last_admin`. | No data change. |
| `0021` | Adds `users.session_version` (default 1). | All restored users get 1. Cookies from the current schema stop working. |
| `0022` | Creates `signup_attempts`. | Empty after the restore. |

Rules for this part:

- Do not run `wrangler d1 migrations apply` by hand and then deploy straight
  after. The deploy runs the same step. Run it once, from `main`, and watch
  the result. `wrangler` records each migration in `d1_migrations`; a
  duplicate column error means someone applied part of it by hand before.
- Do not serve the current worker code against the restored (pre-`0008`)
  schema. The code reads `revision`, `tax_category`, `hash_input`,
  `session_version` and the `pdf_*` tables. Apply migrations first, then let
  the deploy go out. Between the restore and the end of the migrations the
  app must not take writes (step 1).
- If a migration fails mid-way, stop. Do not edit `d1_migrations` by hand and
  do not re-run blindly. The state is now between schemas. Use the undo in
  section 8 or fix the one failing statement, then apply again from the top
  so wrangler skips the ones already recorded.

## 7. Steps

Needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as project secrets
(Freebuff Settings -> Project settings -> Secrets). `time-travel` and
`restore` have no `--remote` flag; they always act on the remote database.
`export` and `execute` need `--remote`.

### Before anything else: stop writes

1. Stop writes. This is a precondition, not a nice-to-have.
   - Announce to users and put the app in maintenance, or stop the worker.
   - A request in flight during the restore is cancelled mid-query. Two
     writers racing the restore leave a schema and data mix you cannot
     reason about.
   - Counts taken while writes continue are not exact. Steps 2 to 4 only
     mean something with writes stopped.

### Read-only checks

2. Read the bookmark (read only):

   ```
   npx wrangler d1 time-travel info invoice --timestamp 2026-12-09T02:56:00Z
   ```

   Confirm: the timestamp is inside the retention window for this database
   (section 2), and the bookmark date is 2026-12-09.

3. Count every table now, still with writes stopped (read only):

   ```
   npx wrangler d1 execute invoice --remote --json --command "SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM invoices) AS invoices, (SELECT COUNT(*) FROM invoice_lines) AS lines, (SELECT COUNT(*) FROM customers) AS customers, (SELECT COUNT(*) FROM items) AS items, (SELECT COUNT(*) FROM settings) AS settings, (SELECT COUNT(*) FROM user_settings) AS user_settings, (SELECT COUNT(*) FROM audit_log) AS audit, (SELECT COUNT(*) FROM pdf_leases) AS pdf_leases, (SELECT COUNT(*) FROM pdf_render_log) AS pdf_render_log, (SELECT COUNT(*) FROM audit_lease) AS audit_lease, (SELECT COUNT(*) FROM login_failures) AS login_failures, (SELECT COUNT(*) FROM signup_attempts) AS signup_attempts"
   ```

   Note: `login_failures` has key `{ email, ip }` now. If this query fails on
   that table, the schema is not at `0022`. Stop and check `d1_migrations`.

   Also note per-table detail the count cannot show: users by `status` and
   `role`, invoices by `status`, how many invoices have a non-empty
   `issued_pdf_key`. Run these as separate read-only queries if the
   decision needs them:

   ```
   npx wrangler d1 execute invoice --remote --json --command "SELECT status, role, COUNT(*) AS n FROM users GROUP BY status, role"
   npx wrangler d1 execute invoice --remote --json --command "SELECT status, COUNT(*) AS n FROM invoices GROUP BY status"
   npx wrangler d1 execute invoice --remote --json --command "SELECT COUNT(*) AS issued_with_pdf FROM invoices WHERE issued_pdf_key IS NOT NULL AND issued_pdf_key <> ''"
   ```

4. Save the current state, D1 and KV (read only on production):

   ```
   npx wrangler d1 export invoice --remote --output backup-after-0008.sql
   node scripts/backup.mjs --out backup-full
   ```

   `scripts/backup.mjs` exports D1 and lists KV objects (issued PDFs and
   images). Keep both outputs. The D1 export alone is not a full backup:
   after a restore the KV keys in the old D1 file are the only record of
   which issued PDFs existed.

   With the KV list in hand, note for later: the count of `issued/` keys,
   and the `image/` keys per user. After the restore, compare them against
   the restored `issued_pdf_key` / `logo_file` / `hanko_file` values.

### Restore

5. Stop writes again if step 1 was lifted for any reason. Do not issue PDFs
   and do not change images from here on.

6. Restore:

   ```
   npx wrangler d1 time-travel restore invoice --timestamp 2026-12-09T02:56:00Z
   ```

   Record `previous_bookmark` from the output. If the command fails, it
   prints no bookmark. Do not retry without reading the error.

7. Check the restored state (read only):

   ```
   npx wrangler d1 execute invoice --remote --command "SELECT name FROM d1_migrations ORDER BY id"
   npx wrangler d1 execute invoice --remote --command "SELECT COUNT(*) FROM invoice_lines"
   npx wrangler d1 execute invoice --remote --command "PRAGMA table_info(invoices)"
   npx wrangler d1 execute invoice --remote --command "PRAGMA table_info(invoice_lines)"
   npx wrangler d1 execute invoice --remote --command "PRAGMA table_info(audit_log)"
   ```

   Expected: `0001`..`0007` listed, `0008` to `0022` not listed; line count
   is not zero; `invoices` has `owner_id` and no `revision` yet;
   `invoice_lines` has no `tax_category` yet; `audit_log` has no
   `prev_hash` / `hash` / `entity` yet.

   If `0007` is missing, restore again to a later timestamp (for example
   `02:56:40Z`) and repeat this step. The second restore prints its own
   `previous_bookmark`; keep both.

8. Apply `0008` to `0022` from `main`, once:

   ```
   npx wrangler d1 migrations apply invoice --remote
   ```

   Or push nothing new and let the next deploy on `main` do it. Do not do
   both. Watch the output: it must list `0008` to `0022` as applied, in
   order, with no error. The fixed `0008` copies `invoice_lines` to
   `invoice_lines_backup`, rebuilds `invoices`, and copies the lines back.
   `0011` rebuilds `audit_log`. `0018` drops and recreates `login_failures`.

   If it stops on a duplicate column, someone applied part of a migration
   by hand. Stop. Read `d1_migrations` and `PRAGMA table_info(...)`. Fix only
   the missing piece, then apply again so wrangler records the rest.

9. Check the result (read only), before you allow writes back:

   ```
   npx wrangler d1 execute invoice --remote --command "SELECT name FROM d1_migrations ORDER BY id"
   npx wrangler d1 execute invoice --remote --command "SELECT COUNT(*) FROM invoice_lines"
   npx wrangler d1 execute invoice --remote --command "PRAGMA table_info(invoices)"
   npx wrangler d1 execute invoice --remote --command "PRAGMA table_info(users)"
   ```

   Expected: `0001`..`0022` listed; `invoice_lines` count equals the count
   in step 7 (the fixed `0008` keeps the lines); `invoices` has `revision`
   and the `issued_*` columns; `users` has `session_version`;
   `login_failures` has key `{ email, ip }`; the tables `pdf_leases`,
   `pdf_render_log`, `audit_lease`, `signup_attempts` exist.

   Audit chain: open the admin audit screen, or run the health check. Old
   rows have empty `hash` and are skipped. New rows must verify. If the
   chain reports a broken row that is not an old empty-hash row, stop and
   look at the row id before you write anything new.

   KV check: compare the KV list from step 4 with the restored D1.
   Invoices whose `issued_pdf_key` is now `NULL` have orphaned PDFs in KV.
   `user_settings.logo_file` / `hanko_file` must still name files that
   exist in KV. Note any mismatch in the incident log; do not delete KV
   objects yet.

10. Deploy or confirm the worker, then check the app: log in (expect one
    forced re-login), open an invoice and confirm that its lines and totals
    show. Do not issue a PDF until the KV check in step 9 is understood,
    because issuing writes a new KV object.

## 8. Undo

```
npx wrangler d1 time-travel restore invoice --bookmark <previous_bookmark>
```

This returns the database to the state just before step 6 (lines still
gone, schema at `0022`). It does not undo KV writes. If you issued PDFs or
changed images after the restore, those KV objects stay.

If step 8 failed half-way, the undo bookmark is still the way back to the
pre-restore state. Restore first, think second. Do not try to patch a
half-migrated schema in place.

## 9. Other options

- **No restore.** `invoice_lines` stays empty (only lines created after
  `0008` exist). Users must retype lines. Nothing else is lost, and no
  migration runs again.
- **Restore and re-import.** Restore, apply migrations, then load rows from
  `backup-after-0008.sql` / `backup-full` for the data created after
  02:56Z. Only worth it for a few records; ids can conflict (`users`,
  `invoices`, `invoice_lines`, `audit_log` all reuse ids after a restore)
  and the work is manual. Audit `id`s from the export must not be mixed
  with new audit rows.
- **Do not re-run `0008` twice.** After step 8 the migrations are recorded,
  and the next deploy skips them.

## 10. Not checked

- Row counts and the real loss: needs the API token. Steps 2 to 4 give them.
- Whether the 02:54:35Z run applied `0007` with data, or only changed schema.
  The step log would show this, but step logs of old runs need a token.
- The Workers plan of this database (Free 7 days vs Paid 30 days). This
  decides whether the target time is still restorable. Step 2 confirms it.
- Whether current `issued_pdf_key` values in production still match KV
  objects. Step 4 lists KV; step 9 compares.
