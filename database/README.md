# dFresh database

| File | What |
|---|---|
| `01_schema.sql` | Creates database `dfresh` and all tables (fresh install only) |
| `02_seed.sql` | All launch content: 3 languages, 154 UI texts, 6 categories, 25 products + 3 colour variants, 84 images, 11 banners, 4 kits, 6 towns, form options, settings, 2 admin users |
| `migrations/` | Every later change, named `YYYYMMDD_short_name.sql`, applied in name order. `20261009_shell_ui_text.sql`: 9 UI keys for the site frame (EN + TA/HI drafts). `20261021_commerce_01_access.sql` to `20261021_commerce_11_notifications.sql`: Commerce, one file per area in dependency order (roles and permissions, settings and lists, approvals, catalogue and prices, stock, customers, orders and invoices, delivery, returns, promotions and wallet, notifications); structure and defaults only, Commerce off, existing admin users mapped to roles (consolidated from the commerce branch's phase files, deploy/DEPLOY.md 4.2) |
| `demo/` | Commerce DEMO only: sample data (SKUs, reorder levels; the interim tables are gone, every table is a migration now), applied by `node scripts/commerce-demo-seed.js`, which refuses any database except `dfresh_commerce`. Never on live |

Both files were executed and verified on MariaDB 10.11 (MySQL 8 compatible) before handover.

## Local setup
```bash
mysql -u root -p < database/01_schema.sql
mysql -u root -p --default-character-set=utf8mb4 < database/02_seed.sql
```
Always use `--default-character-set=utf8mb4` or Tamil / Hindi text turns into `????`.

Then apply every file in `migrations/` in name order (same `--default-character-set=utf8mb4`).

Or run `npm run db:reset`, which does all of it (local only, refuses when `NODE_ENV=production`).

Create an app user. Production MUST use this limited user, never root. Locally,
`npm run db:reset -- --create-app-user` runs the same steps (user from `APP_DB_USER` / `APP_DB_PASSWORD`,
no other database):
```sql
CREATE USER 'dfresh_app'@'localhost' IDENTIFIED BY '<strong password>';
GRANT SELECT, INSERT, UPDATE, DELETE ON dfresh.* TO 'dfresh_app'@'localhost';
-- phase 25: dFresh reads no other database (no dAdmin grants): staff, sign-in codes and session revokes are its own tables
```

## Source of truth
Seed content was generated from `docs/reference/dFresh_Website_Product_List_v0.2.xlsx` and the approved
preview v3. Long dashes were converted to "-". After Phase 0, change content through the admin or the
Excel import, never by editing `02_seed.sql`.
