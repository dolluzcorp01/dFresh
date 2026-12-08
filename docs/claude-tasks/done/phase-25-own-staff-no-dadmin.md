# Phase 25 - dFresh has its own staff records (no dAdmin)

Branch: `stage2` only. Asked by Shoban on 8 Dec 2026: dFresh moves to its own server (165.232.130.106, dfresh.us);
dAdmin stays on the old server (64.227.135.222, dolluzcorp.com) and is a separate app. dFresh must not read dAdmin
any more. The site is not in use yet, so this is done once, on stage2, before the move.

## Rules for this phase
- Nothing is deleted from dAdmin. dFresh reads it ONCE (the import script), read only, and never again.
- No dFresh data is deleted (products, orders, history, leads ... stay as they are).
- The same emp_ids (DZIND...) are kept, so audit history, approvals and orders still name the same people.
- Everyone keeps their current password: the bcrypt hash is copied (never the plain-text column).
- Only what dFresh uses is copied: emp_id, first and last name, work e-mail, mobile, photo, password hash, active,
  left date, job title and department (as text). No bank, ID, address, salary or emergency-contact data.

## Steps
1. Migration: tables `staff`, `login_otp`, `login_session_revoke` in the dFresh database (same column names as the
   dAdmin ones the code reads, so each query only stops pointing at the other database).
2. Every read of dAdmin (`employee`, `login_otp`, `login_session_revoke`, `job_position_config`,
   `department_config`) moves to the dFresh tables. `DADMIN_DB_NAME` goes from the code, `.env.example` and the docs.
3. `npm run staff:import -- --from <dadmin database>`: the one-time copy of the people in `admin_users` (read only on
   dAdmin; refuses to overwrite a staff row unless asked). `npm run staff:add`: the first Admin of a fresh install.
4. Admin > Users and security > Staff: "Add staff" creates the person in dFresh (name, e-mail, mobile, job title,
   department, a first password); the drawer edits those details, sets a new password (signs the person out
   everywhere) and marks someone as left. Same rights as today (Admin; Super admin for an Admin).
5. Tests, scenario scripts and admin checks use the dFresh staff table.

## Acceptance (real output)
- `git grep -i dadmin` in code and config: nothing left (history docs may name it).
- The copy on the dev database: 8 people, names, e-mails, hashes match dAdmin; dAdmin row counts unchanged before
  and after; a sign-in with an existing password works with dAdmin renamed away (proves no read is left).
- Engines, test:api, menu and nav checks, scenarios 0 to 18 (3 copies in parallel), a fresh install (no dAdmin on
  the server) with `staff:add`, long-dash check. Admin layout at 1440 on the Staff page.
- Commit `phase 25: own staff records - dFresh no longer reads dAdmin`, move this file to done/, push, report.
