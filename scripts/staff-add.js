// Adds a person to dFresh's staff and gives them admin access (phase 25): the first Admin of a fresh install, which has
// no dAdmin to copy from. Everyone after that is added on Admin > Users and security > Staff.
//   STAFF_PASSWORD='...' npm run staff:add -- --emp DZIND148 --first Pavithran --last V --email name@dolluzcorp.com [--mobile 98xxxxxxxx] [--role 8]
// The password comes from the STAFF_PASSWORD environment variable (never a command-line argument, so it is not kept in
// the shell history or the process list); at least 10 characters with letters and numbers. --role: 8 Super admin
// (default for the very first person), 1 Admin, or any role id from Roles. The person works at every godown.
require('dotenv').config({ quiet: true });
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? String(args[i + 1] || '').trim() : ''; };
function fail(msg) { console.error(`staff:add refused: ${msg}`); process.exit(1); }

(async () => {
  const emp = opt('--emp'); const first = opt('--first'); const last = opt('--last');
  const email = opt('--email').toLowerCase(); const mobileRaw = opt('--mobile'); const role = Number(opt('--role') || 8);
  const pw = process.env.STAFF_PASSWORD || '';
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(emp)) fail('--emp like DZIND148');
  if (!first || first.length > 100 || last.length > 100) fail('--first (and --last) name, up to 100 characters');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 150) fail('--email: a work e-mail (they sign in with it)');
  const mobile = mobileRaw ? mobileRaw.replace(/\D/g, '').slice(-10) : null;
  if (mobileRaw && !/^[6-9]\d{9}$/.test(mobile)) fail('--mobile: an Indian mobile number (10 digits)');
  if (pw.length < 10 || pw.length > 200 || !/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) fail('STAFF_PASSWORD: at least 10 characters, letters and numbers');
  if (!Number.isInteger(role) || role < 1) fail('--role: a role id');

  const c = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'dfresh', charset: 'utf8mb4', timezone: 'Z' });
  try {
    await c.query("SET time_zone = '+00:00'");
    await c.beginTransaction();
    const [[r]] = await c.query('SELECT role_id, name FROM roles WHERE role_id = ?', [role]);
    if (!r) throw new Error(`no role ${role} (see Admin > Users and security > Roles)`);
    const [[s1]] = await c.query('SELECT emp_id FROM staff WHERE emp_id = ? OR LOWER(emp_mail_id) = ?', [emp, email]);
    if (s1) throw new Error(`${s1.emp_id} is already in staff (with this emp_id or e-mail): change them on Staff instead`);
    const [[a1]] = await c.query('SELECT emp_id FROM admin_users WHERE emp_id = ?', [emp]);
    await c.query(`INSERT INTO staff (emp_id, emp_first_name, emp_last_name, emp_mail_id, emp_mobile_no, account_pass, pass_changed_at, source, created_by)
        VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), 'dfresh', 'staff-add')`, [emp, first, last, email, mobile, await bcrypt.hash(pw, 10)]);
    if (a1) await c.query('UPDATE admin_users SET role_id = ?, is_active = 1, pending_add = 0 WHERE emp_id = ?', [role, emp]);
    else await c.query("INSERT INTO admin_users (emp_id, role, role_id, godowns_all, is_active, pending_add, created_by) VALUES (?, 'admin', ?, 1, 1, 0, 'staff-add')", [emp, role]);
    await c.query("INSERT INTO audit_log (emp_id, action, entity_type, entity_id, after_json) VALUES ('system', 'create', 'staff', ?, ?)",
      [emp, JSON.stringify({ name: `${first} ${last}`.trim(), email, role: r.name, password: 'set', by: 'npm run staff:add' })]);
    await c.commit();
    console.log(`added ${emp} ${`${first} ${last}`.trim()} <${email}> as ${r.name}${a1 ? ' (admin access already existed: role and access set)' : ''}; they sign in with that e-mail and the password given`);
  } catch (e) {
    try { await c.rollback(); } catch { /* nothing open */ }
    console.error(`staff:add failed, nothing changed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await c.end();
  }
})();
