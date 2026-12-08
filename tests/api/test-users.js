// Temporary admin users for the API tests (not a test file itself: npm run test:api runs *.test.js only).
// A session needs an admin_users row with a role_id AND an active staff row (auth.readSession: someone who left the
// company loses access at once). Phase 25: dFresh has its own staff table, so the tests make temporary people there
// (emp_id ZZT-<name>, e-mail <name>.zzt@example.invalid), give each a role, and afterwards remove those staff and
// admin_users rows and only the audit rows written during the run.

/** temporary staff rows: [emp_id] -> made; dropStaff removes only rows made by the same createdBy */
async function makeStaff(db, ids, createdBy) {
  for (const id of ids) {
    const n = id.toLowerCase().replace(/[^a-z0-9]/g, '');
    await db.query(`INSERT INTO staff (emp_id, emp_first_name, emp_last_name, emp_mail_id, active, source, created_by) VALUES (?, 'Test', ?, ?, 1, 'test', ?)
      ON DUPLICATE KEY UPDATE active = 1, deleted_time = NULL`, [id, id, `${n}.zzt@example.invalid`, createdBy]);
  }
}
async function dropStaff(db, ids, createdBy) {
  if (ids.length) await db.query("DELETE FROM staff WHERE emp_id IN (?) AND created_by = ? AND source = 'test'", [ids, createdBy]);
}

/**
 * One temporary person per name: { name: role_id } -> { name: emp_id }. Every godown, like today's users.
 * Returns { ids, release } where release() removes what was added.
 */
async function borrow(db, roles, createdBy) {
  const names = Object.keys(roles);
  const [[{ m: auditFrom }]] = await db.query('SELECT COALESCE(MAX(audit_id), 0) AS m FROM audit_log');
  const ids = {};
  for (const name of names) ids[name] = `ZZT-${name}`.slice(0, 20).toUpperCase();
  await db.query('DELETE FROM admin_users WHERE emp_id IN (?) AND created_by = ?', [Object.values(ids), createdBy]); // a run that crashed
  await makeStaff(db, Object.values(ids), createdBy);
  for (const name of names) {
    await db.query('INSERT INTO admin_users (emp_id, role_id, godowns_all, is_active, created_by) VALUES (?, ?, 1, 1, ?)',
      [ids[name], roles[name], createdBy]);
  }
  const all = Object.values(ids);
  const release = async () => {
    await db.query('DELETE FROM audit_log WHERE audit_id > ? AND emp_id IN (?)', [auditFrom, all]);
    await db.query('DELETE FROM admin_users WHERE emp_id IN (?) AND created_by = ?', [all, createdBy]);
    await dropStaff(db, all, createdBy);
  };
  return { ids, release };
}

/** a temporary custom role with the given rights: { section: ['view', 'edit', ...] } -> role_id; dropRole() removes it */
async function makeRole(db, name, rights) {
  await dropRole(db, name);
  const [r] = await db.query("INSERT INTO roles (name, description, limit_kind, created_by) VALUES (?, 'API test role', 'none', 'api-test')", [name]);
  for (const [section, acts] of Object.entries(rights)) {
    const has = (a) => (acts.includes(a) ? 1 : 0);
    await db.query(
      `INSERT INTO role_permissions (role_id, section, can_view, can_create, can_edit, can_approve, can_cancel, can_export, can_delete)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [r.insertId, section, has('view'), has('create'), has('edit'), has('approve'), has('cancel'), has('export'), has('delete')]
    );
  }
  return r.insertId;
}

async function dropRole(db, name) {
  await db.query("DELETE FROM roles WHERE name = ? AND created_by = 'api-test'", [name]); // role_permissions cascade
}

module.exports = { borrow, makeRole, dropRole, makeStaff, dropStaff };
