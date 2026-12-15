# Plan: recover `invoice_lines` lost by migration 0008

Status: plan only. Nothing was run against production. Last update: 2026-12-15.

## 1. What happened

- Deploy run 48217103235, commit `a65fb45` (2026-12-09T02:57:06Z), applied
  migration `0008` to the
  production D1 database `invoice` (`5e070816-aea6-44c9-8393-b4745c79dfbe`).
- The old `0008` does `DROP TABLE invoices`.
- `invoice_lines.invoice_id` is `REFERENCES invoices(id) ON DELETE CASCADE`, so
  all invoice line rows were deleted with the table.
- There is no other backup. D1 Time Travel is the only source of the data.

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

Still check `d1_migrations` right after the restore (step 6). If `0007` is not
listed, restore again to a later time, for example `02:56:40Z`.

## 4. Data that a restore deletes

Everything written between the target time and now is gone:

- user accounts created or approved after 02:56Z, and their status changes
- invoices, customers, items and settings created after 02:56Z
- `audit_log` rows after 02:56Z
- `invoice_lines` rows of invoices created after 02:57Z (these invoices exist
  now, but their lines are new data, not lost data)
- sessions: users must log in again
- `d1_migrations` goes back to the state at 02:56Z, so `0008` shows as pending

I cannot count these rows now: `CLOUDFLARE_API_TOKEN` is not in this workspace.
Run step 3 to get the numbers before you decide.

## 5. Precondition: fix must be on `main` first

Done. `main` is now `8619cdd` (fast-forward from `97587c1`) and has the fixed
`0008`. Run 48249538670 passed: check job OK, deploy OK, "Apply D1 migrations"
OK (2 s, `0008` already listed, so it was skipped).

After the restore, `d1_migrations` goes back to the old state. The next deploy
on `main` then applies the fixed `0008` one time. It keeps the lines.

## 6. Steps

Needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as project secrets.
`time-travel` and `restore` have no `--remote` flag; they always act on the
remote database.

1. Read the bookmark (read only):

   ```
   npx wrangler d1 time-travel info invoice --timestamp 2026-12-09T02:56:00Z
   ```

2. Count today's data first, for the loss report (read only):

   ```
   npx wrangler d1 execute invoice --remote --json --command "SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM invoices) AS invoices, (SELECT COUNT(*) FROM invoice_lines) AS lines, (SELECT COUNT(*) FROM audit_log) AS audit"
   ```

3. Save the current database to a file, so the newer rows can be re-entered by
   hand if needed:

   ```
   npx wrangler d1 export invoice --remote --output backup-after-0008.sql
   ```

4. Stop writes if possible (short announce to users). In-flight queries are
   cancelled by the restore.

5. Restore:

   ```
   npx wrangler d1 time-travel restore invoice --timestamp 2026-12-09T02:56:00Z
   ```

   Record `previous_bookmark` from the output.

6. Check the result:

   ```
   npx wrangler d1 execute invoice --remote --command "SELECT name FROM d1_migrations ORDER BY id"
   npx wrangler d1 execute invoice --remote --command "SELECT COUNT(*) FROM invoice_lines"
   npx wrangler d1 execute invoice --remote --command "PRAGMA table_info(invoices)"
   ```

   Expected: `0001`..`0007` listed, `0008` not; line count is not zero;
   `invoices` has `owner_id`.

   If `0007` is missing, restore again to a later timestamp (for example
   `02:56:40Z`) and repeat this step.

7. Apply the fixed `0008` from `main`:

   ```
   npx wrangler d1 migrations apply invoice --remote
   ```

   The fixed migration copies `invoice_lines` to `invoice_lines_backup`,
   rebuilds `invoices`, and copies the lines back. Run it once. A deploy does
   the same step, so do not run both.

8. Check the app: open an invoice and confirm that its lines and totals show.

## 7. Undo

```
npx wrangler d1 time-travel restore invoice --bookmark <previous_bookmark>
```

This returns the database to the state just before step 5 (lines still gone).

## 8. Other options

- **No restore.** `invoice_lines` stays empty. Users must retype lines.
  Nothing else is lost.
- **Restore and re-import.** Restore, then load rows from
  `backup-after-0008.sql` for the invoices created after 02:57Z. Only worth it
  for a few records; ids can conflict and the work is manual.
- **Do not re-run `0008` twice.** After step 7 the migration is recorded, and
  the next deploy skips it.

## 9. Not checked

- Row counts and the real loss: needs the API token.
- Whether the 02:54:35Z run applied `0007` with data, or only changed schema.
  The step log would show this, but step logs of old runs need a token.
