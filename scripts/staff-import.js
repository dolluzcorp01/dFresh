// One-time copy of dFresh's people from dAdmin into dFresh's own staff table (phase 25: dFresh no longer reads dAdmin).
//   npm run staff:import -- --from dadmin            copy the people in admin_users who have no staff row yet
//   npm run staff:import -- --from dadmin --dry-run  show what would be copied, change nothing
//   npm run staff:import -- --from dadmin --update   also refresh people already copied (name, e-mail, mobile, photo,
//                                                     job title, department, password hash, active)
// dAdmin is only READ (SELECT on employee, job_position_config, department_config); nothing there changes. Only what
// dFresh uses is copied: emp_id, names, work e-mail, mobile, photo, the bcrypt password hash (never the plain-text
// column), active / left, job title and department as text. Run it where both databases are on one MySQL server
// (the old server, before dFresh moves), with dFresh's DB_NAME in .env.
require('dotenv').config({ quiet: true });
const mysql = require('mysql2/promise');

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const FROM = opt('--from');
const DRY = args.includes('--dry-run');
const UPDATE = args.includes('--update');
const TO = process.env.DB_NAME || 'dfresh';
const IDENT = /^[A-Za-z0-9_]{1,64}$/;

function fail(msg) { console.error(`staff:import refused: ${msg}`); process.exit(1); }

(async () => {
  if (!FROM) fail('say where to copy from: --from <dAdmin database name>');
  if (!IDENT.test(FROM) || !IDENT.test(TO)) fail('database names: letters, digits and _ only');
  if (FROM === TO) fail('--from is dFresh\'s own database');
  const c = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_ADMIN_USER || process.env.DB_USER,
    password: process.env.DB_ADMIN_USER ? process.env.DB_ADMIN_PASSWORD : process.env.DB_PASSWORD, database: TO, charset: 'utf8mb4', timezone: 'Z' });
  try {
    await c.query("SET time_zone = '+00:00'");
    const [[t]] = await c.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = 'staff'", [TO]);
    if (!Number(t.n)) fail(`${TO}.staff is missing: apply database/migrations/20261208_stage2_25_01_own_staff.sql first`);
    const has = async (table) => Number((await c.query('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [FROM, table]))[0][0].n) > 0;
    if (!(await has('employee'))) fail(`${FROM}.employee not found on this MySQL server`);
    const jobs = await has('job_position_config'); const depts = await has('department_config');
    const before = Number((await c.query(`SELECT COUNT(*) AS n FROM \`${FROM}\`.employee`))[0][0].n);

    // the people dFresh knows: everyone in admin_users (active or not), so history keeps their names
    const [rows] = await c.query(
      `SELECT e.emp_id, e.emp_first_name, e.emp_last_name, e.emp_mail_id, e.emp_mobile_no, e.emp_profile_img, e.account_pass, e.active, e.deleted_time,
              ${jobs ? 'j.job_name' : 'NULL'} AS job_name, ${depts ? 'd.department_name' : 'NULL'} AS dept_name, (s.emp_id IS NOT NULL) AS copied
         FROM admin_users a
         JOIN \`${FROM}\`.employee e ON e.emp_id = a.emp_id
         ${jobs ? `LEFT JOIN \`${FROM}\`.job_position_config j ON j.job_id = CAST(e.job_position AS UNSIGNED)` : ''}
         ${depts ? `LEFT JOIN \`${FROM}\`.department_config d ON d.department_id = CAST(e.emp_department AS UNSIGNED)` : ''}
         LEFT JOIN staff s ON s.emp_id = e.emp_id
        ORDER BY e.emp_id`);
    const [missing] = await c.query(`SELECT a.emp_id FROM admin_users a LEFT JOIN \`${FROM}\`.employee e ON e.emp_id = a.emp_id WHERE e.emp_id IS NULL`);

    let added = 0; let updated = 0; let skipped = 0;
    if (!DRY) await c.beginTransaction();
    for (const r of rows) {
      const vals = [r.emp_first_name, r.emp_last_name || '', String(r.emp_mail_id).trim().toLowerCase(), r.emp_mobile_no ? String(r.emp_mobile_no).replace(/\D/g, '').slice(-10) || null : null,
        r.emp_profile_img || null, /^\$2[aby]\$/.test(r.account_pass || '') ? r.account_pass : null, r.job_name || null, r.dept_name || null, Number(r.active) === 1 ? 1 : 0, r.deleted_time || null];
      if (Number(r.copied) && !UPDATE) { skipped += 1; continue; }
      if (DRY) { if (Number(r.copied)) updated += 1; else added += 1; continue; }
      if (Number(r.copied)) {
        await c.query(`UPDATE staff SET emp_first_name = ?, emp_last_name = ?, emp_mail_id = ?, emp_mobile_no = ?, emp_profile_img = ?, account_pass = ?, job_position = ?, emp_department = ?,
            active = ?, deleted_time = ?, updated_by = 'staff-import' WHERE emp_id = ?`, [...vals, r.emp_id]);
        updated += 1;
      } else {
        await c.query(`INSERT INTO staff (emp_id, emp_first_name, emp_last_name, emp_mail_id, emp_mobile_no, emp_profile_img, account_pass, job_position, emp_department, active, deleted_time, source, created_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dadmin-import', 'staff-import')`, [r.emp_id, ...vals]);
        added += 1;
      }
      await c.query(`INSERT INTO audit_log (emp_id, action, entity_type, entity_id, after_json) VALUES ('system', 'import', 'staff', ?, ?)`,
        [r.emp_id, JSON.stringify({ from: FROM, name: `${r.emp_first_name} ${r.emp_last_name || ''}`.trim(), email: vals[2], password: vals[5] ? 'hash copied' : 'none', active: vals[8] })]);
    }
    if (!DRY) await c.commit();
    const after = Number((await c.query(`SELECT COUNT(*) AS n FROM \`${FROM}\`.employee`))[0][0].n);

    console.log(`${DRY ? 'DRY RUN, nothing changed. ' : ''}${FROM} -> ${TO}.staff: ${added} added, ${updated} updated, ${skipped} already there (left as they are)`);
    for (const r of rows) console.log(`  ${r.emp_id}  ${`${r.emp_first_name} ${r.emp_last_name || ''}`.trim().padEnd(28)} ${String(r.emp_mail_id).toLowerCase().padEnd(34)} ${r.job_name || '-'} / ${r.dept_name || '-'}${Number(r.active) === 1 && !r.deleted_time ? '' : '  (left)'}${/^\$2[aby]\$/.test(r.account_pass || '') ? '' : '  (no password: set one on Staff)'}`);
    if (missing.length) console.log(`  not in ${FROM}: ${missing.map((m) => m.emp_id).join(', ')} (add them on Staff or with npm run staff:add)`);
    console.log(`${FROM}.employee rows: ${before} before, ${after} after (read only)`);
  } catch (e) {
    try { await c.rollback(); } catch { /* nothing open */ }
    console.error(`staff:import failed, nothing changed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await c.end();
  }
})();
