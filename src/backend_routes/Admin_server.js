// Admin API /api/dfresh/admin/* (spec F, docs/06_API.md). Sign-in lives in Admin_login_server.js.
// - Every route is registered through route(method, path, role, handler, opts): the role argument is
//   mandatory, so no route can exist without a role check. requireAuth runs before all of them.
//   Roles: viewer (read), editor (content + leads), admin (also settings, users, languages, Excel import).
// - Every write records audit_log (before / after) in the same transaction as the change.
// - opts.content: a successful write busts the public content cache, so the site shows it on the next request.
// - DB constraint errors become 400 / 409 with a plain message; nothing else leaks.
const crypto = require('crypto');
const fs = require('fs');
const express = require('express');
const multer = require('multer');
const { getDBConnection } = require('../../config/db');
const auth = require('./auth');
const entities = require('./admin-entities');
const media = require('./admin-media');
const excel = require('./product-excel');
const theme = require('./excel-theme');
const positions = require('./positions');
const csv = require('./csv');
const contentCache = require('./content-cache');
const { audit } = require('./audit');
const path = require('path');
const mailer = require('./mailer');
const logoCheck = require('./mail-logo-check');
const senderCheck = require('./sendgrid-sender-check');
const loginServer = require('./Admin_login_server');
const fontManager = require('./font-manager');
const outboxWorker = require('./outbox-worker');
const gsheet = require('./gsheet');
const settingRules = require('../shared/settingRules');
const { STAFF_GROUP, RETIRED_KEYS } = require('./text-groups');

const router = express.Router();
const db = getDBConnection(process.env.DB_NAME || 'dfresh').promise();
const { InputError } = entities;
const permissions = require('../shared/permissions');
const approvals = require('./approvals');
const books = require('./books');
const alerts = require('./alerts'); // phase 23: Home > Alerts
const secondAdmin = require('./second-admin');
const commerceSettings = require('./commerce-settings');
const pricing = require('./pricing');
const invoices = require('./invoices');
const godowns = require('./godowns');
const { inScope } = require('./scope-sql');
const MB = 1024 * 1024;
const upload = (maxMb) => multer({ storage: multer.memoryStorage(), limits: { fileSize: maxMb * MB, files: 1 } }).single('file');

router.use('/admin', auth.requireAuth);
// Express 5 leaves req.body undefined without a JSON body; multer replaces it on uploads.
router.use('/admin', (req, res, next) => {
  if (!req.body || typeof req.body !== 'object') req.body = {};
  next();
});

// Midnight today in India, as a UTC DATETIME (created_at is UTC): dashboard "today" / "last 7 days". India has no
// daylight saving, so a fixed +05:30 (no MySQL time zone tables needed).
const IST_TODAY_UTC = "CONVERT_TZ(DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30')), '+05:30', '+00:00')";

const DB_ERRORS = {
  ER_DUP_ENTRY: [409, 'That already exists'],
  ER_NO_REFERENCED_ROW_2: [400, 'It refers to something that does not exist (check the keys and product IDs)'],
  ER_ROW_IS_REFERENCED_2: [409, 'It is still used elsewhere (e.g. by leads or kits); deactivate it instead'],
  ER_DATA_TOO_LONG: [400, 'A value is too long'],
  ER_TRUNCATED_WRONG_VALUE: [400, 'A value has the wrong format'],
  ER_WARN_DATA_OUT_OF_RANGE: [400, 'A number is out of range'],
};

// Every admin route declares its permission (src/shared/permissions.js): "section:action", or "any" for a signed-in
// user (the route then limits what it returns). Commerce sections also need Commerce settings commerce_enabled (404
// while off). The start-up check at the end of this file refuses to start when an /admin route has no declaration.
const DECLARED = new Map(); // "GET /admin/x" -> perm
const COMMERCE_SECTIONS = new Set(permissions.SECTIONS.filter((x) => x.commerce).map((x) => x.key));
async function commerceOn() {
  try {
    const [[r]] = await db.query("SELECT value FROM commerce_settings WHERE setting_key = 'commerce_enabled'");
    return Boolean(r && r.value === '1');
  } catch {
    return false;
  }
}
async function commerceGate(req, res, next) {
  if (await commerceOn()) return next();
  return res.status(404).json({ success: false, message: 'Commerce is switched off (Settings > Commerce settings)' });
}
/** The guards for one declared route (also used by the few routes that send a file instead of JSON). */
function declare(method, path, perm) {
  const p = permissions.parsePerm(perm);
  const key = `${method.toUpperCase()} /admin${path}`;
  if (DECLARED.has(key)) throw new Error(`route declared twice: ${key}`);
  DECLARED.set(key, perm);
  return p.section && COMMERCE_SECTIONS.has(p.section) ? [commerceGate, auth.requirePerm(perm)] : [auth.requirePerm(perm)];
}
const PRODUCT_ENTITIES = ['products', 'categories', 'kits', 'size-picker'];
const entityPerm = (name, action) => `${PRODUCT_ENTITIES.includes(name) ? 'products' : 'content'}:${action}`;
const canDo = (req, section, action = 'view') => permissions.can(req.admin && req.admin.perms, section, action);

function route(method, path, perm, handler, opts = {}) {
  router[method](`/admin${path}`, ...declare(method, path, perm), ...(opts.before || []), async (req, res, next) => {
    try {
      const data = await handler(req, res);
      if (res.headersSent) return undefined;
      if (opts.content && method !== 'get') contentCache.bust();
      return res.status(opts.status || 200).json({ success: true, data: data === undefined ? null : data });
    } catch (err) {
      return next(err);
    }
  });
}

/** Runs fn(conn) in a transaction. After the commit, stock that came onto Good is offered to back-orders (phase 19). */
async function tx(fn) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    require('./stock').flushGoodIn(conn); // eslint-disable-line global-require
    return out;
  } catch (err) {
    await conn.rollback().catch(() => {});
    require('./stock').flushGoodIn(conn, false); // eslint-disable-line global-require
    throw err;
  } finally {
    conn.release();
  }
}

const by = (req) => req.admin.emp_id;
const str = (v, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const page = (req) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const p = Math.max(Number(req.query.page) || 1, 1);
  return { limit, offset: (p - 1) * limit, page: p };
};

/** "Pavithran V V (DZIND148)" for the "Exported on ... by" line of the Excel downloads. */
async function exportedBy(req) {
  const id = req.admin.emp_id;
  try {
    const [[emp]] = await db.query(`SELECT emp_first_name, emp_last_name FROM staff WHERE emp_id = ?`, [id]);
    const name = emp ? [emp.emp_first_name, emp.emp_last_name].filter(Boolean).join(' ') : '';
    return name ? `${name} (${id})` : id;
  } catch {
    return id;
  }
}

// ---------------------------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------------------------
route('get', '/dashboard', 'any', async (req) => {
  const [[leads]] = await db.query(
    `SELECT SUM(created_at >= ${IST_TODAY_UTC}) AS today, SUM(created_at >= ${IST_TODAY_UTC} - INTERVAL 6 DAY) AS last7,
            SUM(status = 'new') AS open_new, COUNT(*) AS total FROM leads`
  );
  const [byForm] = await db.query(
    `SELECT form_type, COUNT(*) AS n FROM leads WHERE created_at >= ${IST_TODAY_UTC} - INTERVAL 6 DAY GROUP BY form_type ORDER BY n DESC`
  );
  const [mail] = await db.query('SELECT status, COUNT(*) AS n FROM mail_outbox GROUP BY status');
  const [sync] = await db.query('SELECT status, COUNT(*) AS n FROM sync_outbox GROUP BY status');
  const counts = (rows) => Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  const [langs] = await db.query('SELECT lang_code, name_en, is_active, is_default FROM languages ORDER BY sort_order');
  const done = await entities.completeness();
  // The privacy / terms bodies are English by rule (CLAUDE.md): not "missing" for the attention panel.
  const [legal] = await db.query(
    `SELECT l.lang_code, COUNT(*) AS n FROM languages l
       CROSS JOIN (SELECT 'legal_privacy_body' AS k UNION ALL SELECT 'legal_terms_body') x
       LEFT JOIN ui_text t ON t.text_key = x.k AND t.lang_code = l.lang_code
      WHERE t.text_key IS NULL GROUP BY l.lang_code`
  );
  const legalMissing = Object.fromEntries(legal.map((r) => [r.lang_code, Number(r.n)]));
  const att = await attention(langs);
  const leadsOk = canDo(req, 'leads');
  const contentOk = canDo(req, 'content');
  const settingsOk = canDo(req, 'settings');
  // figures only for the sections this role can view (the dashboard is open to every signed-in user)
  return {
    can: { leads: leadsOk, content: contentOk, settings: settingsOk },
    leads: leadsOk ? { today: Number(leads.today) || 0, last7: Number(leads.last7) || 0, open_new: Number(leads.open_new) || 0, total: Number(leads.total) } : null,
    byForm: leadsOk ? byForm.map((r) => ({ form_type: r.form_type, n: Number(r.n) })) : [],
    outbox: leadsOk ? { mail: counts(mail), sync: counts(sync) } : { mail: {}, sync: {} },
    languages: contentOk ? langs.map((l) => ({ ...l, missing: done[l.lang_code].total - done[l.lang_code].have, pct: done[l.lang_code].pct, legalMissing: legalMissing[l.lang_code] || 0 })) : [],
    mailLogo: settingsOk ? logoCheck.status() : null, // state 'failing' = red notice: mails use the built-in logo
    fonts: contentOk ? fontManager.status() : [], // status 'full' = red notice: a subset could not be rebuilt, the full font is served
    attention: {
      ...att,
      staleNew: leadsOk ? att.staleNew : 0,
      failed: leadsOk ? att.failed : { leads: 0, mail: 0, sync: 0 },
      emptySettings: settingsOk ? att.emptySettings : [],
      noBrochure: contentOk ? att.noBrochure : [],
    },
  };
});

// "Attention needed" on the dashboard: only what applies; the screen links each line to where it is fixed.
async function attention(langs) {
  const [[a]] = await db.query(
    `SELECT (SELECT COUNT(*) FROM leads WHERE status = 'new' AND created_at < NOW() - INTERVAL 24 HOUR) AS stale_new,
            (SELECT COUNT(*) FROM leads l WHERE ${FAILED_OUTBOX_SQL}) AS failed_leads,
            (SELECT COUNT(*) FROM mail_outbox WHERE status = 'failed' AND lead_id IS NOT NULL) AS failed_mail,
            (SELECT COUNT(*) FROM sync_outbox WHERE status = 'failed') AS failed_sync`
  );
  const [settings] = await db.query("SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN ('gstin', 'ga4_measurement_id')");
  const empty = settings.filter((r) => !String(r.setting_value || '').trim()).map((r) => r.setting_key);
  const [noBrochure] = await db.query(
    `SELECT l.lang_code, l.name_en, l.is_default FROM languages l
      WHERE l.is_active = 1 AND NOT EXISTS (SELECT 1 FROM brochures b WHERE b.lang_code = l.lang_code AND b.is_active = 1)
      ORDER BY l.sort_order`
  );
  return {
    staleNew: Number(a.stale_new),
    failed: { leads: Number(a.failed_leads), mail: Number(a.failed_mail), sync: Number(a.failed_sync) },
    emptySettings: empty, // gstin, ga4_measurement_id
    noBrochure: noBrochure.map((l) => ({ lang_code: l.lang_code, name_en: l.name_en, is_default: Number(l.is_default) === 1 })),
    // languages whose translations are incomplete come from `languages` above (missing > 0)
    activeLanguages: langs.filter((l) => Number(l.is_active)).length,
  };
}

// Sidebar badge (every page change): New leads.
route('get', '/nav-counts', 'any', async (req) => {
  const [[r]] = await db.query("SELECT COUNT(*) AS n FROM leads WHERE status = 'new'");
  return { newLeads: canDo(req, 'leads') ? Number(r.n) : 0, approvals: await approvals.countDecidable(req.admin), alerts: await alertCount(req) };
});

// ---------------------------------------------------------------------------------------------
// Home > Alerts (phase 23, alerts.js): live business alerts and the Admins' events; read, snooze, per-role types
// ---------------------------------------------------------------------------------------------
const alertCache = new Map(); // emp_id -> { at, list }: the bell asks often, the list is worked out at most every 30 s
async function alertList(req, fresh = false) {
  const c = alertCache.get(req.admin.emp_id);
  if (!fresh && c && Date.now() - c.at < 30e3) return c.list;
  if (!(await commerceOn())) return [];
  const list = await alerts.forPerson(db, req.admin, { countDecidable: approvals.countDecidable });
  alertCache.set(req.admin.emp_id, { at: Date.now(), list });
  return list;
}
async function alertCount(req) {
  try { return (await alertList(req)).filter((a) => !a.read).length; } catch (e) { console.error('[alerts]', e.message); return 0; }
}
route('get', '/alerts', 'any', async (req) => {
  const list = await alertList(req, true);
  return { alerts: list, unread: list.filter((a) => !a.read).length, can_settings: Boolean(req.admin.is_admin) };
});
route('post', '/alerts/mark', 'any', async (req) => {
  const b = req.body || {};
  const out = await alerts.mark(db, req.admin.emp_id, b.key, { read: Boolean(b.read), snooze: Boolean(b.snooze) });
  alertCache.delete(req.admin.emp_id);
  return out;
});
route('post', '/alerts/read-all', 'any', async (req) => {
  for (const a of (await alertList(req, true)).filter((x) => !x.read)) await alerts.mark(db, req.admin.emp_id, a.key, { read: true });
  alertCache.delete(req.admin.emp_id);
  return { ok: true };
});
route('get', '/alerts/settings', 'any', async (req) => {
  if (!req.admin.is_admin) throw new InputError('Only an Admin sets which alerts a role gets', 403);
  return alerts.settings(db);
});
route('put', '/alerts/settings', 'any', async (req) => {
  if (!req.admin.is_admin) throw new InputError('Only an Admin sets which alerts a role gets', 403);
  const out = await tx((q) => alerts.saveSettings(q, req.body || {}, by(req)));
  await audit(null, { empId: by(req), action: 'alert_settings', entity: 'role', entityId: String(out.role_id), after: out });
  alertCache.clear();
  return out;
});

// ---------------------------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------------------------
const LEAD_STATUS = ['new', 'contacted', 'qualified', 'won', 'lost', 'spam'];
const LEAD_LIST_COLS = `l.lead_id, l.lead_ref, l.form_type, l.full_name, l.first_name, l.last_name, l.business_name,
  l.business_type, l.town, l.phone, l.email, l.lang_code, l.status, l.assigned_to, l.source_page, l.source_ref, l.created_at, l.first_reply_at, l.lost_reason`;

// A lead with a failed e-mail (mail_outbox) or a failed Google Sheet row (sync_outbox). Alias l = leads.
const FAILED_OUTBOX_SQL = `(EXISTS (SELECT 1 FROM mail_outbox m WHERE m.lead_id = l.lead_id AND m.status = 'failed')
  OR EXISTS (SELECT 1 FROM sync_outbox s WHERE s.lead_id = l.lead_id AND s.status = 'failed'))`;

function leadFilters(q) {
  const where = [];
  const params = [];
  if (q.age === '24h') where.push('l.created_at < NOW() - INTERVAL 24 HOUR'); // older than a day (dashboard: not handled)
  if (q.outbox === 'failed') where.push(FAILED_OUTBOX_SQL);
  if (q.form) { where.push('l.form_type = ?'); params.push(String(q.form)); }
  if (q.status) { where.push('l.status = ?'); params.push(String(q.status)); }
  if (q.lang) { where.push('l.lang_code = ?'); params.push(String(q.lang)); }
  // from / to are India dates (the admin's date pickers); created_at is UTC
  if (q.from) { where.push("l.created_at >= CONVERT_TZ(?, '+05:30', '+00:00')"); params.push(String(q.from)); }
  if (q.to) { where.push("l.created_at < CONVERT_TZ(? + INTERVAL 1 DAY, '+05:30', '+00:00')"); params.push(String(q.to)); }
  if (q.ref) { where.push('l.lead_ref = ?'); params.push(String(q.ref)); }
  if (q.q) {
    const like = `%${String(q.q).trim().slice(0, 100).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    where.push('(l.lead_ref LIKE ? OR l.full_name LIKE ? OR l.first_name LIKE ? OR l.last_name LIKE ? OR l.business_name LIKE ? OR l.phone LIKE ? OR l.email LIKE ? OR l.town LIKE ?)');
    params.push(like, like, like, like, like, like, like, like);
  }
  for (const d of ['from', 'to']) if (q[d] && !/^\d{4}-\d{2}-\d{2}$/.test(String(q[d]))) throw new InputError(`${d}: date as YYYY-MM-DD`);
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

// "98765 43210": how the site writes a phone; text with a space is never taken for a number (no 9.88E+09, and no
// "number stored as text" flag in Excel).
const phoneText = (p) => (/^\d{10}$/.test(String(p || '')) ? `${p.slice(0, 5)} ${p.slice(5)}` : p);

/** The leads matching the list filters (max 10000, newest first), for the CSV and Excel downloads. */
async function leadsForExport(query) {
  const f = leadFilters(query);
  const [rows] = await db.query(
    `SELECT l.lead_ref, l.created_at, l.form_type, l.status, l.full_name, l.first_name, l.last_name, l.business_name,
            l.business_type, l.town, l.phone, l.email, l.monthly_quantity, l.message, l.details_json, l.lang_code,
            l.source_page, l.source_ref, l.assigned_to, l.staff_notes,
            (SELECT GROUP_CONCAT(product_id ORDER BY product_id SEPARATOR ' ') FROM lead_products p WHERE p.lead_id = l.lead_id) AS products
       FROM leads l ${f.sql} ORDER BY l.lead_id DESC LIMIT 10000`,
    f.params
  );
  return rows;
}

// The list filters in words, for the Excel "Filters:" line (null = none).
const LEAD_FILTER_LABELS = { form: 'form', status: 'status', lang: 'language', from: 'from', to: 'to', q: 'search', ref: 'ref', age: 'older than', outbox: 'e-mail / sheet row' };
function leadFilterText(query) {
  const parts = Object.entries(LEAD_FILTER_LABELS)
    .filter(([k]) => typeof query[k] === 'string' && query[k].trim())
    .map(([k, label]) => `${label} = ${String(query[k]).trim().slice(0, 60)}`);
  return parts.length ? parts.join(', ') : null;
}

route('get', '/leads/export.csv', 'leads:export', async (req, res) => {
  const rows = await leadsForExport(req.query);
  const head = ['lead_ref', 'created_at_ist', 'form_type', 'status', 'full_name', 'first_name', 'last_name', 'business_name',
    'business_type', 'town', 'phone', 'email', 'products', 'monthly_quantity', 'message', 'details', 'lang', 'source_page',
    'source_ref', 'assigned_to', 'staff_notes'];
  const body = csv.stringify([head, ...rows.map((r) => [r.lead_ref, r.created_at && theme.istStamp(r.created_at), r.form_type,
    r.status, r.full_name, r.first_name, r.last_name, r.business_name, r.business_type, r.town, r.phone, r.email, r.products,
    r.monthly_quantity, r.message, r.details_json ? JSON.stringify(r.details_json) : '', r.lang_code, r.source_page,
    r.source_ref, r.assigned_to, r.staff_notes])]);
  await audit(null, { empId: by(req), action: 'export', entity: 'lead', after: { filters: req.query, rows: rows.length } });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="dfresh-leads-${theme.istStamp(new Date(), false)}.csv"`, 'Cache-Control': 'no-store' });
  res.send(body);
});

// Same leads and filters as the CSV, as a branded Excel file: phones and GST as text, received as a real date,
// the distributor details in their own columns.
route('get', '/leads/export.xlsx', 'leads:export', async (req, res) => {
  const rows = await leadsForExport(req.query);
  const detail = (r, k) => {
    const d = r.details_json ? (typeof r.details_json === 'string' ? JSON.parse(r.details_json) : r.details_json) : {};
    return d[k] ?? null;
  };
  const wb = theme.newWorkbook('dFresh Leads');
  theme.tableSheet(wb, 'Leads', {
    title: 'dFresh Leads',
    exportedBy: await exportedBy(req),
    filters: leadFilterText(req.query),
    // Lead ref + Name first: kept in view on screen and repeated on every printed page (2 pages wide), so each
    // page says whose row it is.
    freezeCols: 2,
    print: { pagesWide: 2, repeatCols: 2 },
    columns: [
      { header: 'Lead ref', width: 13 }, { header: 'Name', width: 22 }, { header: 'Received', type: 'date' },
      { header: 'Form', width: 12 }, { header: 'Status', width: 11 }, { header: 'Business / firm', width: 24 },
      { header: 'Business type', width: 15 }, { header: 'Town', width: 16 }, { header: 'Phone', width: 13 },
      { header: 'E-mail', width: 28 }, { header: 'Products', width: 30 }, { header: 'No. of products', type: 'number', width: 10 },
      { header: 'Monthly quantity', width: 16 }, { header: 'Message', width: 40, wrap: true }, { header: 'GST no.', width: 18 },
      { header: 'Areas covered', width: 24 }, { header: 'Godown / vehicles', width: 12 }, { header: 'Brands handled', width: 22 },
      { header: 'Monthly tissue sales', width: 14 }, { header: 'Language', width: 10 }, { header: 'Page', width: 18 },
      { header: 'Opened from', width: 16 }, { header: 'Assigned to', width: 13 }, { header: 'Staff notes', width: 36, wrap: true },
    ],
    rows: rows.map((r) => [
      r.lead_ref, r.full_name || [r.first_name, r.last_name].filter(Boolean).join(' '), r.created_at, r.form_type, r.status,
      r.business_name, r.business_type, r.town, phoneText(r.phone), r.email, r.products, r.products ? r.products.split(' ').length : 0,
      r.monthly_quantity, r.message, detail(r, 'gst_no'), detail(r, 'areas'), detail(r, 'godown_vehicles'), detail(r, 'brands'),
      detail(r, 'monthly_sales'), r.lang_code, r.source_page, r.source_ref, r.assigned_to, r.staff_notes,
    ]),
  });
  const bytes = await theme.send(res, wb, `dFresh_Leads_${theme.istStamp(new Date(), false)}.xlsx`);
  await audit(null, { empId: by(req), action: 'export', entity: 'lead', after: { filters: req.query, rows: rows.length, file: 'leads.xlsx', bytes } });
});

// Live admin (polled every 15 s while the tab is visible): leads newer than ?since=<lead_id>. Light: two counts and
// the newest id. No since = just the newest id (the starting point). { lastId, added, newLeads }
route('get', '/leads/changes', 'leads:view', async (req) => {
  const since = /^\d{1,15}$/.test(String(req.query.since || '')) ? Number(req.query.since) : null;
  const [[r]] = await db.query(
    `SELECT COALESCE(MAX(lead_id), 0) AS last_id, SUM(status = 'new') AS new_leads,
            SUM(lead_id > ?) AS added FROM leads`,
    [since === null ? Number.MAX_SAFE_INTEGER : since]
  );
  return { lastId: Number(r.last_id), added: Number(r.added) || 0, newLeads: Number(r.new_leads) || 0 };
});

// phase 19 (v23): a role with "Own customers only" sees the enquiries given to them and new ones nobody has picked up
const leadOwn = (req) => (req.admin && req.admin.ownOnly ? req.admin.emp_id : null);
function leadScoped(req, f) {
  const own = leadOwn(req);
  if (!own) return f;
  const cond = "(l.assigned_to = ? OR (l.assigned_to IS NULL AND l.status = 'new'))";
  return { sql: f.sql ? `${f.sql} AND ${cond}` : `WHERE ${cond}`, params: [...f.params, own] };
}
route('get', '/leads', 'leads:view', async (req) => {
  const f = leadScoped(req, leadFilters(req.query));
  const pg = page(req);
  const [rows] = await db.query(`SELECT ${LEAD_LIST_COLS} FROM leads l ${f.sql} ORDER BY l.lead_id DESC LIMIT ? OFFSET ?`, [...f.params, pg.limit, pg.offset]);
  const [[c]] = await db.query(`SELECT COUNT(*) AS n FROM leads l ${f.sql}`, f.params);
  return { rows, total: Number(c.n), page: pg.page, limit: pg.limit };
});

async function leadDetail(id) {
  const [[lead]] = await db.query(
    `SELECT ${LEAD_LIST_COLS}, l.monthly_quantity, l.message, l.details_json, l.consent_given, l.consent_text, l.consent_at,
            l.staff_notes, l.user_agent, l.sheet_synced_at, l.updated_at FROM leads l WHERE l.lead_id = ?`, [id]
  );
  if (!lead) return null;
  const [products] = await db.query(
    `SELECT lp.product_id, t.name FROM lead_products lp
       LEFT JOIN product_translations t ON t.product_id = lp.product_id AND t.lang_code = (SELECT lang_code FROM languages WHERE is_default = 1 LIMIT 1)
      WHERE lp.lead_id = ? ORDER BY lp.product_id`, [id]
  );
  const [mail] = await db.query(
    'SELECT mail_id AS id, purpose, to_email, status, attempts, last_error, created_at, sent_at, provider_msg_id FROM mail_outbox WHERE lead_id = ? ORDER BY mail_id', [id]
  );
  const [sync] = await db.query(
    'SELECT sync_id AS id, target, status, attempts, last_error, created_at, done_at FROM sync_outbox WHERE lead_id = ? ORDER BY sync_id', [id]
  );
  return { ...lead, products, outbox: { mail, sync } };
}

route('get', '/leads/:id', 'leads:view', async (req) => {
  const lead = await leadDetail(Number(req.params.id));
  if (!lead) throw new InputError('Lead not found', 404);
  const own = leadOwn(req);
  if (own && lead.assigned_to !== own && !(lead.assigned_to === null && lead.status === 'new')) throw new InputError('This enquiry is given to someone else', 403);
  // the form's fields in its own order (phase 24: Website > Forms > Form rules, the same rows the site and the API use)
  const fr = require('./form-rules'); // eslint-disable-line global-require
  return { ...lead, form_fields: (fr.fieldsOf(await fr.load(db), lead.form_type) || []).map((f) => f.name) };
});

route('patch', '/leads/:id', 'leads:edit', async (req) => {
  const id = Number(req.params.id);
  const before = await leadDetail(id);
  if (!before) throw new InputError('Lead not found', 404);
  const own = leadOwn(req);
  if (own && before.assigned_to !== own && !(before.assigned_to === null && before.status === 'new')) throw new InputError('This enquiry is given to someone else', 403);
  if (own && 'assigned_to' in req.body && str(req.body.assigned_to, 20) && str(req.body.assigned_to, 20) !== own) throw new InputError('Sales can pick up an enquiry for themselves, not give it to someone else.', 403);
  const set = {};
  if ('status' in req.body) {
    if (!LEAD_STATUS.includes(req.body.status)) throw new InputError(`status: one of ${LEAD_STATUS.join(', ')}`);
    set.status = req.body.status;
  }
  if ('assigned_to' in req.body) {
    const emp = str(req.body.assigned_to, 20);
    if (emp) {
      const [[u]] = await db.query('SELECT emp_id FROM admin_users WHERE emp_id = ?', [emp]);
      if (!u) throw new InputError('assigned_to: not a dFresh admin user');
    }
    set.assigned_to = emp;
  }
  if ('staff_notes' in req.body) {
    const notes = typeof req.body.staff_notes === 'string' ? req.body.staff_notes.slice(0, 5000) : null;
    set.staff_notes = notes && notes.trim() ? notes : null;
  }
  if (!Object.keys(set).length) throw new InputError('Nothing to change');
  await tx(async (q) => {
    await q.query(`UPDATE leads SET ${Object.keys(set).map((c) => `${c} = ?`).join(', ')} WHERE lead_id = ?`, [...Object.values(set), id]);
    const pick = (o) => Object.fromEntries(Object.keys(set).map((k) => [k, o[k]]));
    await audit(q, { empId: by(req), action: 'update', entity: 'lead', entityId: before.lead_ref, before: pick(before), after: set });
  });
  return leadDetail(id);
});

// Delete a lead (admin only: test leads before launch day, junk). Its products, e-mail rows and sheet-queue row go
// with it (ON DELETE CASCADE). A row the sheet sync already wrote stays in the Google Sheet: delete it there by its
// Lead Ref (the answer says whether there is one). Audited without the visitor's personal data.
route('delete', '/leads/:id', 'leads:delete', async (req) => {
  const id = Number(req.params.id);
  const before = await leadDetail(id);
  if (!before) throw new InputError('Lead not found', 404);
  await tx(async (q) => {
    await q.query('DELETE FROM leads WHERE lead_id = ?', [id]);
    await audit(q, {
      empId: by(req), action: 'delete', entity: 'lead', entityId: before.lead_ref,
      before: { lead_ref: before.lead_ref, form_type: before.form_type, created_at: before.created_at, sheet_synced_at: before.sheet_synced_at },
    });
  });
  return { lead_ref: before.lead_ref, sheetRow: Boolean(before.sheet_synced_at) };
});

route('post', '/outbox/:type/:id/retry', 'leads:edit', async (req) => {
  const box = { mail: ['mail_outbox', 'mail_id'], sync: ['sync_outbox', 'sync_id'] }[req.params.type];
  if (!box) throw new InputError('type: mail or sync', 404);
  const id = Number(req.params.id);
  return tx(async (q) => {
    const [[row]] = await q.query(`SELECT status, attempts, last_error FROM ${box[0]} WHERE ${box[1]} = ?`, [id]);
    if (!row) throw new InputError('Not found', 404);
    if (row.status !== 'failed') throw new InputError(`Only a failed row can be retried (this one is ${row.status})`, 409);
    await q.query(`UPDATE ${box[0]} SET status = 'pending', attempts = 0, next_attempt_at = NOW() WHERE ${box[1]} = ?`, [id]);
    await audit(q, { empId: by(req), action: 'retry', entity: box[0], entityId: id, before: row, after: { status: 'pending', attempts: 0 } });
    return { id, status: 'pending' };
  });
});

route('get', '/assignees', 'leads:view', async () => {
  const [rows] = await db.query(
    `SELECT a.emp_id, (SELECT r.name FROM roles r WHERE r.role_id = a.role_id) AS role, TRIM(CONCAT(COALESCE(e.emp_first_name, ''), ' ', COALESCE(e.emp_last_name, ''))) AS name
       FROM admin_users a LEFT JOIN staff e ON e.emp_id = a.emp_id
      WHERE a.is_active = 1 ORDER BY name`
  );
  return rows;
});

// ---------------------------------------------------------------------------------------------
// Products: Excel and images (registered before the generic /products/:id routes)
// ---------------------------------------------------------------------------------------------
route('get', '/products/export.xlsx', 'products:export', async (req, res) => {
  const wb = await excel.buildWorkbook(db, { who: await exportedBy(req) });
  const bytes = await theme.send(res, wb, `dFresh_Product_List_${theme.istStamp(new Date(), false)}.xlsx`);
  await audit(null, { empId: by(req), action: 'export', entity: 'product', after: { file: 'products.xlsx', bytes } });
});

route('post', '/products/import', 'products:edit', async (req) => {
  if (!req.file) throw new InputError('Choose the .xlsx file');
  const dryRun = req.query.dryRun !== '0';
  // The dry run hands back the file's fingerprint; Apply must send it and the same file: a changed file needs a new
  // dry run. Apply checks everything again on the live data, inside its transaction.
  const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
  if (dryRun) {
    const { plan, ...report } = await excel.diffWorkbook(db, req.file.buffer);
    return { dryRun: true, fileHash, ...report };
  }
  if (req.query.hash !== fileHash) throw new InputError('This file is not the one that passed the dry run (or it changed since). Run the dry run again.');
  const { report, changes } = await tx(async (q) => {
    const { plan, ...rep } = await excel.diffWorkbook(q, req.file.buffer);
    if (!rep.ok) throw new InputError(`Fix the ${rep.errors.length} error(s) first (run the dry run again): ${rep.errors.slice(0, 3).join(' | ')}`);
    const out = await excel.applyPlan(q, plan, by(req));
    for (const c of out) await audit(q, { empId: by(req), action: 'import', entity: c.entity, entityId: c.id, before: c.before, after: c.after });
    return { report: rep, changes: out };
  });
  contentCache.bust();
  return { dryRun: false, applied: changes.length, fileHash, ...report };
}, { before: [upload(5)] });

route('post', '/products/:id/images', 'products:edit', async (req) => {
  const [id] = entities.parseId(entities.ENTITIES.products, req.params.id);
  const position = Number(req.body.position);
  if (![1, 2, 3].includes(position)) throw new InputError('position: 1, 2 or 3');
  if (!req.file) throw new InputError('Choose a photo');
  const product = await entities.load('products', [id]);
  if (!product) throw new InputError('Product not found', 404);
  const saved = await media.saveProductImage(req.file.buffer, id, position);
  const old = product.images.find((i) => i.position === position);
  try {
    await tx(async (q) => {
      await q.query(
        `INSERT INTO product_images (product_id, position, file_name, width, height) VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE file_name = VALUES(file_name), width = VALUES(width), height = VALUES(height)`,
        [id, position, saved.file_name, saved.width, saved.height]
      );
      await audit(q, { empId: by(req), action: old ? 'update' : 'create', entity: 'product_image', entityId: `${id}#${position}`, before: old || null, after: { position, file_name: saved.file_name, bytes: saved.bytes } });
    });
  } catch (err) {
    media.removeProductImage(saved.file_name);
    throw err;
  }
  if (old && old.file_name !== saved.file_name) media.removeProductImage(old.file_name);
  return { ...saved, original_bytes: req.file.size };
}, { content: true, before: [upload(8)] });

route('delete', '/products/:id/images/:position', 'products:edit', async (req) => {
  const [id] = entities.parseId(entities.ENTITIES.products, req.params.id);
  const position = Number(req.params.position);
  const [[img]] = await db.query('SELECT position, file_name FROM product_images WHERE product_id = ? AND position = ?', [id, position]);
  if (!img) throw new InputError('No photo at that position', 404);
  const [[pst]] = await db.query('SELECT status, (SELECT COUNT(*) FROM product_images WHERE product_id = ?) AS n FROM products WHERE product_id = ?', [id, id]);
  if (pst && Number(pst.n) === 1 && ['active', 'hidden'].includes(pst.status)) throw new InputError('Cannot remove the last picture: an active product must keep at least one. Add another first, or change its status.', 409);
  await tx(async (q) => {
    await q.query('DELETE FROM product_images WHERE product_id = ? AND position = ?', [id, position]);
    await audit(q, { empId: by(req), action: 'delete', entity: 'product_image', entityId: `${id}#${position}`, before: img });
  });
  media.removeProductImage(img.file_name);
}, { content: true });

route('put', '/products/:id/images/order', 'products:edit', async (req) => {
  const [id] = entities.parseId(entities.ENTITIES.products, req.params.id);
  const order = Array.isArray(req.body.order) ? req.body.order.map(Number) : [];
  return tx(async (q) => {
    const [imgs] = await q.query('SELECT position, file_name FROM product_images WHERE product_id = ? ORDER BY position', [id]);
    const have = imgs.map((i) => i.position).sort().join(',');
    if ([...order].sort().join(',') !== have) throw new InputError(`order must list the current positions (${have})`);
    // Move out of the 1-3 range first: (product_id, position) is unique.
    await q.query('UPDATE product_images SET position = position + 10 WHERE product_id = ?', [id]);
    for (const [i, pos] of order.entries()) {
      await q.query('UPDATE product_images SET position = ? WHERE product_id = ? AND position = ?', [i + 1, id, pos + 10]);
    }
    await audit(q, { empId: by(req), action: 'reorder', entity: 'product_image', entityId: id, before: imgs, after: { order } });
    const [after] = await q.query('SELECT position, file_name FROM product_images WHERE product_id = ? ORDER BY position', [id]);
    return after;
  });
}, { content: true });

// Banner photos (desktop 1920x800, mobile 1080x1350)
route('post', '/banners/:id/image', 'content:edit', async (req) => {
  const [key] = entities.parseId(entities.ENTITIES.banners, req.params.id);
  const kind = req.query.kind;
  if (!['desktop', 'mobile'].includes(kind)) throw new InputError('kind: desktop or mobile');
  if (!req.file) throw new InputError('Choose a photo');
  const [[banner]] = await db.query('SELECT desktop_file, mobile_file FROM banners WHERE banner_key = ?', [key]);
  if (!banner) throw new InputError('Banner not found', 404);
  const saved = await media.saveBanner(req.file.buffer, key, kind);
  const col = `${kind}_file`;
  await tx(async (q) => {
    await q.query(`UPDATE banners SET ${col} = ?, updated_by = ? WHERE banner_key = ?`, [saved.file_name, by(req), key]);
    await audit(q, { empId: by(req), action: 'update', entity: 'banner', entityId: key, before: { [col]: banner[col] }, after: { [col]: saved.file_name } });
  });
  media.removeBanner(banner[col], kind);
  return saved;
}, { content: true, before: [upload(8)] });

// ---------------------------------------------------------------------------------------------
// Generic content sections (products, categories, banners, kits, form-options, size-picker)
// ---------------------------------------------------------------------------------------------
// Button target per Button action (the admin offers the same choices, EntityPage.js): products / products_home have
// none (stored empty), products_category = a category key, section = a home section, form = a lead form.
// banner buttons: the shared list (src/shared/siteTargets.js; the home doors use the same)
const siteTargets = require('../shared/siteTargets');
// Banner key: what it is used for (so a rename knows what to move):
//   - banners row + banner_translations (foreign key ON UPDATE CASCADE: follows by itself)
//   - leads.source_ref of leads sent from this banner's form button (BannerSlider passes it as the form's ref)
//   - audit_log.entity_id of this banner's history
//   - new photo file names start with it (<key>-desktop-<hash>.webp); stored names stay valid after a rename
//   - the analytics click event (banner_click { banner: key }): outside this database, earlier clicks keep the old key
const BANNER_KEY = /^[a-z0-9-]{2,30}$/;
async function bannerKeyCheck(q, key, self) {
  const k = String(key || '').trim();
  if (!k) throw new InputError('Key is required');
  if (!BANNER_KEY.test(k)) throw new InputError('Key: 2 to 30 characters, only lowercase letters a-z, digits 0-9 and hyphens (-). No spaces.');
  const [[taken]] = await q.query('SELECT banner_key FROM banners WHERE banner_key = ? AND banner_key <> ?', [k, self || '']);
  if (taken) throw new InputError(`Key '${k}' is already used by another banner. Pick another one.`);
  return k;
}
async function renameBanner(q, from, to, empId) {
  const k = await bannerKeyCheck(q, to, from);
  await q.query('UPDATE banners SET banner_key = ?, updated_by = ? WHERE banner_key = ?', [k, empId, from]); // translations cascade
  // leads from this banner's form; a kit key that happens to be the same word is a kit's lead, left alone
  await q.query('UPDATE leads SET source_ref = ? WHERE source_ref = ? AND NOT EXISTS (SELECT 1 FROM kits WHERE kit_key = ?)', [k, from, from]);
  await q.query("UPDATE audit_log SET entity_id = ? WHERE entity_type = 'banner' AND entity_id = ?", [k, from]);
  await audit(q, { empId, action: 'rename', entity: 'banner', entityId: k, before: { banner_key: from }, after: { banner_key: k } });
  return k;
}

// (phase 24: the town helpers went with the towns table; the map is on Delivery areas, website-routes.js)

// Form options: where each stored value is used. Leads keep the stored value (business_type column; monthly_sales and
// godown_vehicles (yes_no) inside details_json); kits keep a business_type. A value used by a lead never changes (old
// leads must stay readable); an unused one can be renamed (kits follow, in the same transaction).
const OPTION_VALUE = /^[a-z0-9_]{1,40}$/;
const LIST_KEY = /^[a-z0-9_]{2,40}$/;
async function optionUse(q, list, value) {
  let leads = 0;
  if (list === 'business_type') [[{ n: leads }]] = await q.query('SELECT COUNT(*) AS n FROM leads WHERE business_type = ?', [value]);
  else if (list === 'monthly_sales') [[{ n: leads }]] = await q.query("SELECT COUNT(*) AS n FROM leads WHERE JSON_UNQUOTE(JSON_EXTRACT(details_json, '$.monthly_sales')) = ?", [value]);
  else if (list === 'yes_no') [[{ n: leads }]] = await q.query("SELECT COUNT(*) AS n FROM leads WHERE JSON_UNQUOTE(JSON_EXTRACT(details_json, '$.godown_vehicles')) = ?", [value]);
  const [[{ n: kits }]] = list === 'business_type' ? await q.query('SELECT COUNT(*) AS n FROM kits WHERE business_type = ?', [value]) : [[{ n: 0 }]];
  return { leads: Number(leads), kits: Number(kits) };
}
async function optionGuard(q, body, current) {
  if (!current) {
    const list = String(body.list_key || '').trim();
    if (!LIST_KEY.test(list)) throw new InputError('List: 2 to 40 characters, only lowercase letters a-z, digits 0-9 and _ (e.g. business_type).');
    body.list_key = list;
    const v = String(body.option_value || '').trim();
    if (!OPTION_VALUE.test(v)) throw new InputError('Stored value: only lowercase letters a-z, digits 0-9 and _ (e.g. under_50k), up to 40.');
    const [[taken]] = await q.query('SELECT option_value FROM form_options WHERE list_key = ? AND option_value = ?', [list, v]);
    if (taken) throw new InputError(`'${v}' is already in the list ${list}.`);
    body.option_value = v;
  }
}
async function renameOption(q, current, to, empId) {
  const v = String(to || '').trim();
  if (!OPTION_VALUE.test(v)) throw new InputError('Stored value: only lowercase letters a-z, digits 0-9 and _ (e.g. under_50k), up to 40.');
  const use = await optionUse(q, current.list_key, current.option_value);
  if (use.leads) throw new InputError(`'${current.option_value}' is used in ${use.leads} lead(s), so it cannot change (old leads must stay readable). Add a new option and switch this one off instead.`);
  const [[taken]] = await q.query('SELECT option_value FROM form_options WHERE list_key = ? AND option_value = ?', [current.list_key, v]);
  if (taken) throw new InputError(`'${v}' is already in the list ${current.list_key}.`);
  await q.query('UPDATE form_options SET option_value = ? WHERE list_key = ? AND option_value = ?', [v, current.list_key, current.option_value]); // translations cascade
  if (current.list_key === 'business_type') await q.query('UPDATE kits SET business_type = ? WHERE business_type = ?', [v, current.option_value]);
  const oldId = `${current.list_key}~${current.option_value}`;
  const newId = `${current.list_key}~${v}`;
  await q.query("UPDATE audit_log SET entity_id = ? WHERE entity_type = 'form_option' AND entity_id = ?", [newId, oldId]);
  await audit(q, { empId, action: 'rename', entity: 'form_option', entityId: newId, before: { option_value: current.option_value }, after: { option_value: v } });
  return [current.list_key, v];
}
// Drag and drop inside one list: `values` must be exactly that list's stored values; they become 1..n.
async function reorderOptions(q, list, values) {
  const [rows] = await q.query('SELECT option_value FROM form_options WHERE list_key = ?', [list]);
  const have = new Set(rows.map((r) => r.option_value));
  if (!Array.isArray(values) || values.length !== have.size || new Set(values).size !== values.length || values.some((x) => !have.has(x))) {
    throw new InputError('The order must list every option of the list exactly once (reload the page and drag again)');
  }
  for (const [i, v] of values.entries()) await q.query('UPDATE form_options SET sort_order = ? WHERE list_key = ? AND option_value = ?', [i + 1, list, v]);
}

async function bannerGuard(q, body, current) {
  if (!current) body.banner_key = await bannerKeyCheck(q, body.banner_key, null);
  const desktop = current ? current.desktop_file : '';
  const mobile = current ? current.mobile_file : '';
  const active = 'is_active' in body ? Number(entities.coerce('is_active', { type: 'bool' }, body.is_active)) : (current ? current.is_active : 0);
  if (active && (!desktop || !mobile)) throw new InputError('Upload the desktop and the mobile photo before switching the banner on');
  // phase 24: show from / until (India days): until is on or after from
  const from = 'show_from' in body ? body.show_from : current && current.show_from;
  const until = 'show_until' in body ? body.show_until : current && current.show_until;
  const day = (v) => (v ? require('../shared/istDate').ymd(v) : ''); // eslint-disable-line global-require
  if (day(from) && day(until) && day(until) < day(from)) throw new InputError('Show until: on or after Show from');
  if (!('cta_action' in body) && !('cta_target' in body)) return;
  const action = 'cta_action' in body ? body.cta_action : current && current.cta_action;
  const target = 'cta_target' in body ? body.cta_target : current && current.cta_target;
  const t = target === null || target === undefined ? '' : String(target).trim();
  if (action === 'products' || action === 'products_home') { body.cta_target = null; return; }
  if (!siteTargets.ACTIONS.includes(action)) throw new InputError(`Button action: one of ${siteTargets.ACTIONS.join(', ')}`);
  const [cats] = await q.query('SELECT category_key FROM categories');
  const why = siteTargets.actionProblem(action, t, cats.map((c) => c.category_key));
  if (why) throw new InputError(`Button target: ${why}`);
  body.cta_target = t;
}

// A category's own Google / share texts (Translations group "Google and sharing", src/shared/pageMeta.js): created
// with the category in the default language (title "<name> | dFresh", description = the home description), removed
// with it (its ui_text rows go by ON DELETE CASCADE).
const seoKeys = (categoryKey) => [`seo_cat_${categoryKey}_t`, `seo_cat_${categoryKey}_d`];
async function categorySeoTexts(q, cat, empId) {
  const { def } = await entities.languages(q);
  const [t, d] = seoKeys(cat.category_key);
  const about = `Products page for the category "${cat.category_key}"`;
  await q.query(
    `INSERT IGNORE INTO ui_text_keys (text_key, group_name, description, allows_html, max_chars) VALUES
       (?, 'Google and sharing', ?, 0, 60), (?, 'Google and sharing', ?, 0, 160)`,
    [t, `${about}: title in Google results, the browser tab and share previews. Changes no text on the page.`,
      d, `${about}: description in Google results and share previews. Changes no text on the page.`]
  );
  const name = cat.tr && cat.tr[def] ? cat.tr[def].name : cat.category_key;
  const [[home]] = await q.query("SELECT value FROM ui_text WHERE text_key = 'seo_home_d' AND lang_code = ?", [def]);
  await q.query('INSERT IGNORE INTO ui_text (text_key, lang_code, value, updated_by) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
    [t, def, `${name} | dFresh`, empId, d, def, home ? home.value : name, empId]);
}

const AUDIT_LABEL = {
  products: 'product', categories: 'category', banners: 'banner', kits: 'kit',
  'form-options': 'form_option', 'size-picker': 'size_picker',
};

// Size picker: "Selected first" belongs to one size only; ticking it on one row unticks the others.
async function oneSelectedFirst(q, row) {
  if (Number(row.is_default) === 1) await q.query('UPDATE size_picker SET is_default = 0 WHERE size_id <> ? AND is_default = 1', [row.size_id]);
}

// Featured on Home: the featured products in their new order (drag and drop), 1..n.
route('post', '/products/featured-order', 'products:edit', async (req) => tx(async (q) => {
  const [before] = await q.query('SELECT product_id, featured_order FROM products WHERE is_featured = 1 ORDER BY featured_order');
  await positions.reorderFeatured(q, req.body.order);
  await audit(q, { empId: by(req), action: 'reorder', entity: 'featured', before, after: { order: req.body.order } });
}), { content: true });

for (const name of Object.keys(entities.ENTITIES)) {
  const e = entities.ENTITIES[name];
  const label = AUDIT_LABEL[name];

  // banners also get photo_check: each photo's real size (missing / wrong size shows a warning in the admin)
  route('get', `/${name}`, entityPerm(name, 'view'), async () => {
    const rows = await entities.load(name);
    if (name === 'banners') for (const r of rows) r.photo_check = await media.bannerPhotoCheck(r);
    if (name === 'form-options') for (const r of rows) r.used = await optionUse(db, r.list_key, r.option_value);
    return rows;
  });

  route('get', `/${name}/:id`, entityPerm(name, 'view'), async (req) => {
    const row = await entities.load(name, entities.parseId(e, req.params.id));
    if (!row) throw new InputError('Not found', 404);
    if (name === 'banners') row.photo_check = await media.bannerPhotoCheck(row);
    if (name === 'form-options') row.used = await optionUse(db, row.list_key, row.option_value);
    return row;
  });

  // Drag and drop. Products: one category's main products or one main product's colour versions at a time
  // ({ category } or { parent }); categories, kits, banners: the whole list (positions.js: exactly every row, 1..n).
  route('post', `/${name}/reorder`, entityPerm(name, 'edit'), async (req) => tx(async (q) => {
    const before = (await entities.load(name, null, q)).map((r) => ({ id: entities.idOf(e, r), sort_order: r.sort_order }));
    if (name === 'form-options') {
      if (!req.body.list) throw new InputError('Say which list is reordered');
      await reorderOptions(q, String(req.body.list), (req.body.order || []).map((x) => String(x).split('~').pop()));
    } else if (positions.has(name)) {
      const of = name === 'products' ? { category_key: req.body.category || null, variant_of: req.body.parent || null } : {};
      if (name === 'products' && !of.category_key && !of.variant_of) throw new InputError('Say which category (or main product) is reordered');
      await positions.reorder(q, name, req.body.order, of);
    } else {
      await entities.reorder(q, name, req.body.order);
    }
    await audit(q, { empId: by(req), action: 'reorder', entity: label, before, after: { order: req.body.order, ...(name === 'products' ? { category: req.body.category, parent: req.body.parent } : {}) } });
  }), { content: true });

  route('post', `/${name}`, entityPerm(name, 'create'), async (req) => tx(async (q) => {
    if (name === 'products') throw new InputError('Create products in Masters > Catalogue > Products and SKUs (they start as a Draft).', 410); // phase 14
    if (name === 'banners') await bannerGuard(q, req.body, null);
    if (name === 'form-options') {
      await optionGuard(q, req.body, null);
      // the end of its list (the number the form showed is only a preview)
      const [[n]] = await q.query('SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM form_options WHERE list_key = ? FOR UPDATE', [req.body.list_key]);
      req.body.sort_order = Number(n.next);
    }
    await positions.prepare(q, name, req.body, null); // a new row without a position goes to the end of its list
    const keyValues = await entities.create(q, name, req.body || {}, by(req));
    const after = await entities.load(name, keyValues, q);
    if (name === 'size-picker') await oneSelectedFirst(q, after);
    if (name === 'categories') await categorySeoTexts(q, after, by(req));
    await audit(q, { empId: by(req), action: 'create', entity: label, entityId: entities.idOf(e, after), after });
    return after;
  }), { content: true, status: 201 });

  route('put', `/${name}/:id`, entityPerm(name, 'edit'), async (req) => tx(async (q) => {
    let keyValues = entities.parseId(e, req.params.id);
    const before = await entities.load(name, keyValues, q);
    if (!before) throw new InputError('Not found', 404);
    // a banner's key can be renamed: every reference moves with it, in this same transaction
    if (name === 'banners' && req.body && req.body.banner_key !== undefined && String(req.body.banner_key).trim() !== before.banner_key) {
      keyValues = [await renameBanner(q, before.banner_key, req.body.banner_key, by(req))];
    }
    if (name === 'form-options' && req.body && req.body.option_value !== undefined && String(req.body.option_value).trim() !== before.option_value) {
      keyValues = await renameOption(q, before, req.body.option_value, by(req));
    }
    if (name === 'banners') await bannerGuard(q, req.body || {}, before);
    const tidy = await positions.prepare(q, name, req.body || {}, before);
    await entities.update(q, name, keyValues, req.body || {}, by(req));
    await positions.tidyUp(q, name, tidy);
    const after = await entities.load(name, keyValues, q);
    if (name === 'size-picker') await oneSelectedFirst(q, after);
    if (name === 'form-options') after.used = await optionUse(q, after.list_key, after.option_value);
    await audit(q, { empId: by(req), action: 'update', entity: label, entityId: entities.idOf(e, after), before, after });
    return after;
  }), { content: true });

  route('delete', `/${name}/:id`, entityPerm(name, 'delete'), async (req) => {
    const keyValues = entities.parseId(e, req.params.id);
    const before = await tx(async (q) => {
      const row = await entities.load(name, keyValues, q);
      if (!row) throw new InputError('Not found', 404);
      await entities.remove(q, name, keyValues);
      await positions.afterDelete(q, name, row);
      if (name === 'categories') await q.query('DELETE FROM ui_text_keys WHERE text_key IN (?, ?)', seoKeys(row.category_key));
      await audit(q, { empId: by(req), action: 'delete', entity: label, entityId: req.params.id, before: row });
      return row;
    });
    if (name === 'products') before.images.forEach((i) => media.removeProductImage(i.file_name));
    if (name === 'banners') { media.removeBanner(before.desktop_file, 'desktop'); media.removeBanner(before.mobile_file, 'mobile'); }
  }, { content: true });
}

// ---------------------------------------------------------------------------------------------
// UI text (Translations grid)
// ---------------------------------------------------------------------------------------------
async function uiTextGrid() {
  const [keys] = await db.query(
    'SELECT text_key, group_name, description, allows_html, max_chars FROM ui_text_keys WHERE text_key NOT IN (?) ORDER BY group_name, text_key', [RETIRED_KEYS]
  );
  const [vals] = await db.query('SELECT text_key, lang_code, value FROM ui_text');
  const map = new Map(keys.map((k) => [k.text_key, {
    ...k, allows_html: Number(k.allows_html), max_chars: k.max_chars === null ? null : Number(k.max_chars),
    default_only: k.group_name === STAFF_GROUP, values: {},
  }]));
  for (const v of vals) if (map.has(v.text_key)) map.get(v.text_key).values[v.lang_code] = v.value;
  return [...map.values()];
}

route('get', '/ui-text', 'content:view', async () => {
  const langs = await entities.languages();
  return { languages: langs.codes, default: langs.def, keys: await uiTextGrid() };
});

route('get', '/ui-text/export.csv', 'content:export', async (req, res) => {
  const langs = await entities.languages();
  const rows = await uiTextGrid();
  const body = csv.stringify([['key', 'group', 'description', ...langs.codes],
    ...rows.map((r) => [r.text_key, r.group_name, r.description, ...langs.codes.map((l) => r.values[l] ?? '')])]);
  await audit(null, { empId: by(req), action: 'export', entity: 'ui_text', after: { rows: rows.length, languages: langs.codes } });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="dFresh_Translations.csv"', 'Cache-Control': 'no-store' });
  res.send(body);
});

// The same grid as a branded Excel file, for reading and review (the import stays CSV).
route('get', '/ui-text/export.xlsx', 'content:export', async (req, res) => {
  const langs = await entities.languages();
  const [langRows] = await db.query('SELECT lang_code, name_en FROM languages');
  const nameOf = Object.fromEntries(langRows.map((l) => [l.lang_code, l.name_en]));
  const rows = await uiTextGrid();
  const wb = theme.newWorkbook('dFresh Translations');
  theme.tableSheet(wb, 'Translations', {
    title: 'dFresh Translations',
    exportedBy: await exportedBy(req),
    filters: null,
    freezeCols: 1,
    columns: [
      { header: 'Key', width: 22 }, { header: 'Group', width: 16 }, { header: 'Description', width: 34, wrap: true },
      ...langs.codes.map((l) => ({ header: `${nameOf[l] || l} (${l})`, width: 44, wrap: true })),
    ],
    rows: rows.map((r) => [r.text_key, r.group_name, r.description, ...langs.codes.map((l) => r.values[l] ?? null)]),
  });
  const bytes = await theme.send(res, wb, `dFresh_Translations_${theme.istStamp(new Date(), false)}.xlsx`);
  await audit(null, { empId: by(req), action: 'export', entity: 'ui_text', after: { rows: rows.length, languages: langs.codes, file: 'translations.xlsx', bytes } });
});

/** Writes one ui_text cell; empty = delete (falls back to the default language), never for the default. */
async function setUiText(q, key, lang, value, empId, langs) {
  const v = typeof value === 'string' ? value.replace(/\r\n/g, '\n') : '';
  if (v.length > 20000) throw new InputError(`${key} (${lang}): too long`);
  const [[before]] = await q.query('SELECT value FROM ui_text WHERE text_key = ? AND lang_code = ?', [key, lang]);
  const old = before ? before.value : null;
  if (!v.trim()) {
    if (lang === langs.def) throw new InputError(`${key}: the ${lang} text cannot be empty`);
    if (old === null) return false;
    await q.query('DELETE FROM ui_text WHERE text_key = ? AND lang_code = ?', [key, lang]);
  } else {
    if (old === v) return false;
    await q.query(
      'INSERT INTO ui_text (text_key, lang_code, value, updated_by) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_by = VALUES(updated_by)',
      [key, lang, v, empId]
    );
  }
  await audit(q, { empId, action: 'update', entity: 'ui_text', entityId: `${key}/${lang}`, before: { value: old }, after: { value: v.trim() ? v : null } });
  return true;
}

route('put', '/ui-text/:key/:lang', 'content:edit', async (req) => {
  const langs = await entities.languages();
  if (!langs.codes.includes(req.params.lang)) throw new InputError('Unknown language', 404);
  const [[k]] = await db.query('SELECT text_key FROM ui_text_keys WHERE text_key = ?', [req.params.key]);
  if (!k) throw new InputError('Unknown key', 404);
  const changed = await tx((q) => setUiText(q, req.params.key, req.params.lang, req.body.value, by(req), langs));
  return { changed };
}, { content: true });

route('post', '/ui-text/import', 'content:edit', async (req) => {
  if (!req.file) throw new InputError('Choose the CSV file');
  const dryRun = req.query.dryRun !== '0';
  let rows;
  try {
    rows = csv.parse(req.file.buffer.toString('utf8'));
  } catch (err) {
    throw new InputError(err.message);
  }
  const [head, ...data] = rows;
  if (!head || head[0] !== 'key') throw new InputError('First column must be "key" (use the exported sheet)');
  const langs = await entities.languages();
  const known = new Set((await uiTextGrid()).map((r) => r.text_key));
  const langCols = head.map((h, i) => [h, i]).filter(([h]) => langs.codes.includes(h));
  const unknownColumns = head.filter((h) => !['key', 'group', 'description'].includes(h) && !langs.codes.includes(h));
  const grid = new Map((await uiTextGrid()).map((r) => [r.text_key, r.values]));
  const changes = [];
  const errors = [];
  for (const [n, r] of data.entries()) {
    const key = (r[0] || '').trim();
    if (RETIRED_KEYS.includes(key)) continue; // a text the site no longer shows (text-groups.js): an older CSV may still have it
    if (!known.has(key)) { errors.push(`row ${n + 2}: unknown key "${key}"`); continue; }
    for (const [lang, i] of langCols) {
      const v = (r[i] ?? '').replace(/\r\n/g, '\n');
      const old = grid.get(key)[lang] ?? null;
      const now = v.trim() ? v : null;
      if (old === now) continue;
      if (!now && lang === langs.def) { errors.push(`row ${n + 2}: ${key} ${lang} cannot be empty`); continue; }
      changes.push({ key, lang, before: old, after: now });
    }
  }
  const report = { dryRun, changes: changes.length, list: changes.slice(0, 500), unknownColumns, errors };
  if (dryRun) return report;
  if (errors.length) throw new InputError(`Fix the ${errors.length} error(s) first`);
  await tx(async (q) => { for (const c of changes) await setUiText(q, c.key, c.lang, c.after || '', by(req), langs); });
  return report;
}, { content: true, before: [upload(2)] });

// ---------------------------------------------------------------------------------------------
// Languages (admin writes)
// ---------------------------------------------------------------------------------------------
const LANG_COLS = {
  name_en: { type: 'text', max: 50 }, native_name: { type: 'text', max: 50 }, switch_label: { type: 'text', max: 20 },
  html_lang: { type: 'text', max: 20 }, dir: { type: 'enum', values: ['ltr', 'rtl'] },
  font_family: { type: 'text', max: 120, nullable: true }, is_active: { type: 'bool' }, sort_order: { type: 'int' },
};

function langValues(body, creating) {
  // script (fonts/scripts.json, the admin's Script list) sets font_family and dir together
  if (typeof body.script === 'string' && body.script) {
    const s = fontManager.CATALOG.find((x) => x.script === body.script);
    if (!s) throw new InputError(`script: one of ${fontManager.CATALOG.map((x) => x.script).join(', ')}`);
    body = { ...body, font_family: s.family, dir: s.dir }; // eslint-disable-line no-param-reassign
  }
  const out = {};
  for (const [c, def] of Object.entries(LANG_COLS)) {
    if (!(c in body)) {
      if (creating && c === 'is_active') out[c] = 0;
      else if (creating && c === 'sort_order') out[c] = 99;
      else if (creating && c === 'dir') out[c] = 'ltr';
      else if (creating && !def.nullable) throw new InputError(`${c} is required`);
      continue;
    }
    out[c] = entities.coerce(c, def, body[c]);
  }
  if (out.html_lang && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(out.html_lang)) throw new InputError('html_lang like te-IN');
  // the server only has fonts for the scripts in its catalog
  if (out.font_family && !fontManager.CATALOG.some((x) => x.family === out.font_family)) {
    throw new InputError(`font_family: one of ${fontManager.CATALOG.map((x) => x.family).join(', ')} (pick the Script)`);
  }
  return out;
}

const LANG_SELECT = 'SELECT lang_code, name_en, native_name, switch_label, html_lang, dir, font_family, is_default, is_active, sort_order FROM languages';

route('get', '/fonts', 'content:view', async () => ({ scripts: fontManager.CATALOG, fonts: fontManager.status() }));

route('get', '/languages', 'any', async () => {
  const [rows] = await db.query(`${LANG_SELECT} ORDER BY sort_order, lang_code`);
  const done = await entities.completeness();
  const [bros] = await db.query('SELECT lang_code FROM brochures');
  const script = (family) => (fontManager.CATALOG.find((x) => x.family === family) || {}).script || null;
  return rows.map((r) => ({
    ...r,
    script: script(r.font_family),
    font: fontManager.familyStatus(r.font_family), // null while the language is off (its font is only built when used)
    completeness: done[r.lang_code],
    brochure: bros.some((b) => b.lang_code === r.lang_code),
  }));
});

route('post', '/languages', 'content:create', async (req) => tx(async (q) => {
  const code = String(req.body.lang_code || '').trim();
  if (!/^[a-z]{2,3}$/.test(code)) throw new InputError('lang_code: 2-3 lower-case letters (the URL prefix, e.g. te)');
  const vals = { lang_code: code, ...langValues(req.body, true), is_default: 0 };
  // a new language goes to the end of the list (any number from the form is ignored); FOR UPDATE: no shared number
  const [[n]] = await q.query('SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM languages FOR UPDATE');
  vals.sort_order = Number(n.next);
  const cols = Object.keys(vals);
  await q.query(`INSERT INTO languages (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, Object.values(vals));
  const [[after]] = await q.query(`${LANG_SELECT} WHERE lang_code = ?`, [code]);
  await audit(q, { empId: by(req), action: 'create', entity: 'language', entityId: code, after });
  return after;
}), { content: true, status: 201 });

route('put', '/languages/:code', 'content:edit', async (req) => tx(async (q) => {
  const [[before]] = await q.query(`${LANG_SELECT} WHERE lang_code = ?`, [req.params.code]);
  if (!before) throw new InputError('Language not found', 404);
  const vals = langValues(req.body, false);
  if (Number(before.is_default) === 1 && 'is_active' in vals && !vals.is_active) throw new InputError('The default language cannot be switched off');
  if (!Object.keys(vals).length) throw new InputError('Nothing to change');
  await q.query(`UPDATE languages SET ${Object.keys(vals).map((c) => `${c} = ?`).join(', ')} WHERE lang_code = ?`, [...Object.values(vals), before.lang_code]);
  const [[after]] = await q.query(`${LANG_SELECT} WHERE lang_code = ?`, [before.lang_code]);
  await audit(q, { empId: by(req), action: 'update', entity: 'language', entityId: before.lang_code, before, after });
  return after;
}), { content: true });

route('delete', '/languages/:code', 'content:delete', async (req) => tx(async (q) => {
  const [[before]] = await q.query(`${LANG_SELECT} WHERE lang_code = ?`, [req.params.code]);
  if (!before) throw new InputError('Language not found', 404);
  if (Number(before.is_default) === 1) throw new InputError('The default language cannot be deleted');
  if (Number(before.is_active) === 1) throw new InputError('Switch the language off before deleting it');
  const [[bro]] = await q.query('SELECT file_name FROM brochures WHERE lang_code = ?', [before.lang_code]);
  if (bro) throw new InputError('Delete this language\'s brochure first', 409);
  const counts = {};
  for (const t of ['ui_text', ...entities.TRANSLATED.map((x) => x.tr.table)]) {
    const [[c]] = await q.query(`SELECT COUNT(*) AS n FROM ${t} WHERE lang_code = ?`, [before.lang_code]);
    counts[t] = Number(c.n);
  }
  await q.query('DELETE FROM languages WHERE lang_code = ?', [before.lang_code]); // translations cascade
  await audit(q, { empId: by(req), action: 'delete', entity: 'language', entityId: before.lang_code, before: { ...before, translation_rows_deleted: counts } });
  return { deleted: before.lang_code, translation_rows_deleted: counts };
}), { content: true });

// ---------------------------------------------------------------------------------------------
// Brochures (PDF per language, private/brochures/<lang>/)
// ---------------------------------------------------------------------------------------------
route('get', '/brochures', 'content:view', async () => {
  const [rows] = await db.query('SELECT lang_code, file_name, file_size_kb, is_active, uploaded_by, uploaded_at FROM brochures ORDER BY lang_code');
  return rows.map((r) => ({ ...r, on_disk: Boolean(media.brochurePath(r.lang_code, r.file_name) && fs.existsSync(media.brochurePath(r.lang_code, r.file_name))) }));
});

route('get', '/brochures/:lang/file', 'content:view', async (req, res) => {
  const [[row]] = await db.query('SELECT lang_code, file_name FROM brochures WHERE lang_code = ?', [req.params.lang]);
  const file = row && media.brochurePath(row.lang_code, row.file_name);
  if (!file || !fs.existsSync(file)) throw new InputError('No brochure file for this language', 404);
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${row.file_name}"`, 'Cache-Control': 'no-store' });
  res.send(fs.readFileSync(file));
});

route('post', '/brochures/:lang', 'content:create', async (req) => {
  const langs = await entities.languages();
  const lang = req.params.lang;
  if (!langs.codes.includes(lang)) throw new InputError('Unknown language', 404);
  if (!req.file) throw new InputError('Choose the PDF');
  const saved = media.saveBrochure(req.file.buffer, lang);
  const [[old]] = await db.query('SELECT file_name, file_size_kb FROM brochures WHERE lang_code = ?', [lang]);
  try {
    await tx(async (q) => {
      await q.query(
        `INSERT INTO brochures (lang_code, file_name, file_size_kb, is_active, uploaded_by) VALUES (?, ?, ?, 1, ?)
         ON DUPLICATE KEY UPDATE file_name = VALUES(file_name), file_size_kb = VALUES(file_size_kb), is_active = 1,
                                 uploaded_by = VALUES(uploaded_by), uploaded_at = NOW()`,
        [lang, saved.file_name, saved.size_kb, by(req)]
      );
      await audit(q, { empId: by(req), action: old ? 'update' : 'create', entity: 'brochure', entityId: lang, before: old || null, after: saved });
    });
  } catch (err) {
    media.removeBrochure(lang, saved.file_name);
    throw err;
  }
  if (old && old.file_name !== saved.file_name) media.removeBrochure(lang, old.file_name);
  return saved;
}, { before: [upload(5)] });

route('delete', '/brochures/:lang', 'content:delete', async (req) => {
  const [[old]] = await db.query('SELECT lang_code, file_name, file_size_kb FROM brochures WHERE lang_code = ?', [req.params.lang]);
  if (!old) throw new InputError('No brochure for this language', 404);
  await tx(async (q) => {
    await q.query('DELETE FROM brochures WHERE lang_code = ?', [old.lang_code]);
    await audit(q, { empId: by(req), action: 'delete', entity: 'brochure', entityId: old.lang_code, before: old });
  });
  media.removeBrochure(old.lang_code, old.file_name);
});

// ---------------------------------------------------------------------------------------------
// Settings, admin users, audit log (admin only)
// ---------------------------------------------------------------------------------------------
const SEO_NOINDEX_FROM = 'Set on the server by the developer (SEO_NOINDEX): this server is never indexed';
route('get', '/settings', 'settings:view', async () => {
  const [rows] = await db.query('SELECT setting_key, setting_value, is_public, description, updated_by, updated_at FROM site_settings ORDER BY setting_key');
  // phase 24: a change waiting for a second Admin (leads e-mail, lead sheet, two-step sign-in off)
  const [waits] = await db.query("SELECT approval_id, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.key')) AS k, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.value')) AS v, requested_by FROM approvals WHERE kind = 'rule_change' AND status = 'pending' AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.t')) = 'site_setting'");
  const waiting = Object.fromEntries(waits.map((w) => [w.k, { approval_id: w.approval_id, value: w.v, by: w.requested_by }]));
  // SEO_NOINDEX=true (a staging server) keeps the site out of search engines whatever the switch says (seo.js)
  return rows.map((r) => ({ ...(r.setting_key === 'site_indexing' && process.env.SEO_NOINDEX === 'true'
    ? { ...r, setting_value: 'off', fixed_from: SEO_NOINDEX_FROM } : r), ...(waiting[r.setting_key] ? { waiting: waiting[r.setting_key] } : {}) }));
});

// phase 24: settings a second Admin signs (owner's notes, rows 97, 100, 101): where every lead goes, the lead sheet,
// and two-step sign-in off. The change waits as a "rule_change" request (second-admin.js) and is made when approved.
const SECOND_ADMIN_SETTINGS = { lead_email: 'Where enquiry e-mails go', gsheet_spreadsheet_id: 'Google sheet for leads', two_step_login: 'Two-step sign-in' };
secondAdmin.on('site_setting', {
  async apply(q, p, empId) {
    const [[row]] = await q.query('SELECT setting_value FROM site_settings WHERE setting_key = ? FOR UPDATE', [p.key]);
    if (!row) return;
    await q.query('UPDATE site_settings SET setting_value = ?, updated_by = ? WHERE setting_key = ?', [p.value, empId, p.key]);
    await audit(q, { empId, action: 'update', entity: 'setting', entityId: p.key, before: { value: row.setting_value }, after: { value: p.value, approved: true } });
  },
});
async function askSetting(req, key, value) {
  return tx(async (q) => {
    const [[before]] = await q.query('SELECT setting_value FROM site_settings WHERE setting_key = ?', [key]);
    if (!before) throw new InputError('Unknown setting', 404);
    if (before.setting_value === value) return { setting_key: key, setting_value: value, unchanged: true };
    const shown = (v) => (key === 'gsheet_spreadsheet_id' ? (v ? `sheet ${String(v).slice(0, 8)}...` : 'none') : v || 'empty');
    return { setting_key: key, ...(await secondAdmin.ask(q, { t: 'site_setting', dk: `setting:${key}`, summary: `${SECOND_ADMIN_SETTINGS[key]}: ${shown(before.setting_value)} to ${shown(value)}`, payload: { key, value } }, by(req))) };
  });
}

// phase 24: the verified SendGrid senders the mail sender is picked from (Site settings; read only, never throws)
route('get', '/website/senders', 'settings:view', async () => senderCheck.senders());

// Settings holding a picture (uploaded below; typed values are refused) and settings naming a product.
const IMAGE_SETTINGS = { share_image: media.saveShareImage, about_image: media.saveAboutImage };
const PRODUCT_SETTINGS = ['door_home_product', 'door_biz_product'];
// The sender of every mail (lead alerts, sign-in codes): admin only, whatever role the settings route ever gets, and
// mail_from must be a sender SendGrid accepts (sendgrid-sender-check.js), or every mail would be refused.
const SENDER_SETTINGS = ['mail_from', 'mail_from_name'];
const SENDER_WARNING = 'This address is not verified in SendGrid. All e-mails (lead alerts, login codes) would stop. Verify it in SendGrid first.';

// phase 13: the company's facts have one place, Admin > Company (its GSTIN, PAN and state checks); not here
const COMPANY_KEYS = ['company_name', 'cin', 'gstin', 'office_phone', 'public_email', 'whatsapp_display', 'whatsapp_number'];
route('put', '/settings/:key', 'settings:edit', async (req) => {
  if (COMPANY_KEYS.includes(req.params.key)) throw new InputError('This is a company fact: change it in Admin > Company', 409);
  const raw = typeof req.body.value === 'string' ? req.body.value.trim() : '';
  if (raw.length > 20000) throw new InputError('Too long');
  if (SENDER_SETTINGS.includes(req.params.key) && !canDo(req, 'settings', 'edit')) {
    throw new InputError('Only an admin can change the mail sender', 403);
  }
  if (req.params.key === 'two_step_login') throw new InputError('Use the switch: turning two-step sign-in on or off has its own steps');
  if (req.params.key === 'site_indexing' && process.env.SEO_NOINDEX === 'true') throw new InputError(`Not changed here. ${SEO_NOINDEX_FROM}.`, 409);
  // phones, e-mails, GA4 ID, sheet ID: the same rules as the admin page (src/shared/settingRules.js), tidied
  if (settingRules.DERIVED[req.params.key]) throw new InputError(`${req.params.key} follows ${settingRules.DERIVED[req.params.key]}: change that one instead`);
  const checked = settingRules.checkSetting(req.params.key, raw);
  if (checked.error) throw new InputError(checked.error);
  const value = checked.value;
  if (IMAGE_SETTINGS[req.params.key] && value) throw new InputError('Use Upload to change this picture (or Remove to clear it)');
  if (PRODUCT_SETTINGS.includes(req.params.key)) {
    const [[p]] = await db.query('SELECT product_id FROM products WHERE product_id = ? AND variant_of IS NULL', [value]);
    if (!p) throw new InputError('Pick a product from the list');
  }
  // The hosted mail logo is fetched and checked BEFORE anything is saved (outside the transaction: up to 5 s).
  let logo = null;
  if (req.params.key === 'mail_logo_url' && value) {
    logo = await logoCheck.check(value);
    if (!logo.ok) throw new InputError(`Logo URL not saved: ${logo.reason}.`);
  }
  // mail_from: asked to SendGrid BEFORE anything is saved (read only, up to 6 s). Not verified = refused. Check could
  // not run (no network, key without the scope) = refused with code 'sender_unchecked' until the admin confirms the
  // same warning in the page (confirmUnverified). The outcome goes into the audit entry.
  let sendgrid;
  if (req.params.key === 'mail_from' && value) {
    const sg = await senderCheck.check(value);
    if (sg.state === 'not_verified') throw new InputError(SENDER_WARNING);
    if (sg.state === 'verified') sendgrid = sg.how;
    else if (req.body.confirmUnverified === true) sendgrid = `not checked (${sg.reason}); saved after the warning was confirmed`;
    else {
      const err = new InputError(`SendGrid could not be checked: ${sg.reason}. ${SENDER_WARNING}`, 409);
      err.code = 'sender_unchecked';
      throw err;
    }
  }
  if (SECOND_ADMIN_SETTINGS[req.params.key]) return askSetting(req, req.params.key, value); // waits for a second Admin
  const saved = await tx(async (q) => {
    const [[before]] = await q.query('SELECT setting_key, setting_value FROM site_settings WHERE setting_key = ?', [req.params.key]);
    if (!before) throw new InputError('Unknown setting', 404);
    await q.query('UPDATE site_settings SET setting_value = ?, updated_by = ? WHERE setting_key = ?', [value, by(req), before.setting_key]);
    await audit(q, { empId: by(req), action: 'update', entity: 'setting', entityId: before.setting_key, before: { value: before.setting_value }, after: sendgrid ? { value, sendgrid } : { value } });
    // settings computed from this one (the wa.me number from the WhatsApp display number), in the same transaction
    for (const [derived, source] of Object.entries(settingRules.DERIVED)) {
      if (source !== before.setting_key) continue;
      const next = derived === 'whatsapp_number' ? settingRules.whatsappNumber(value) : value;
      const [[old]] = await q.query('SELECT setting_value FROM site_settings WHERE setting_key = ?', [derived]);
      if (old && old.setting_value !== next) {
        await q.query('UPDATE site_settings SET setting_value = ?, updated_by = ? WHERE setting_key = ?', [next, by(req), derived]);
        await audit(q, { empId: by(req), action: 'update', entity: 'setting', entityId: derived, before: { value: old.setting_value }, after: { value: next } });
      }
    }
    return { setting_key: before.setting_key, setting_value: value, before: before.setting_value };
  });
  if (saved.setting_key === 'mail_logo_url') logoCheck.record(value, logo);
  if (IMAGE_SETTINGS[saved.setting_key]) media.removeSettingImage(saved.before);
  return { setting_key: saved.setting_key, setting_value: saved.setting_value };
}, { content: true });

// Two-step sign-in switch (site_settings two_step_login, read by Admin_login_server.js at every sign-in). Admin only,
// each change in the audit log. Off: one call (the page asks first). On: /on e-mails a code to the admin making the
// change; /on/confirm with that code switches it on. Without the code nothing is saved, so nobody is locked out by
// a mail that never arrives.
async function setTwoStep(req, value, how) {
  await tx(async (q) => {
    const [[before]] = await q.query("SELECT setting_value FROM site_settings WHERE setting_key = 'two_step_login' FOR UPDATE");
    if (!before) throw new InputError('The two_step_login setting is missing: apply database/migrations/20261017_two_step_login.sql', 404);
    if (before.setting_value === value) return;
    await q.query("UPDATE site_settings SET setting_value = ?, updated_by = ? WHERE setting_key = 'two_step_login'", [value, by(req)]);
    await audit(q, { empId: by(req), action: 'update', entity: 'setting', entityId: 'two_step_login', before: { value: before.setting_value }, after: { value, how } });
  });
  return { setting_key: 'two_step_login', setting_value: value };
}

// phase 24 (owner's note, row 101): turning two-step sign-in off waits for a second Admin; turning it on keeps its code check
route('post', '/settings/two-step-login/off', 'settings:edit', async (req) => askSetting(req, 'two_step_login', 'off'));

route('post', '/settings/two-step-login/on', 'settings:edit', async (req) => {
  const sent = await loginServer.sendSwitchCode(req.admin.emp_id);
  if (!sent.ok) throw new InputError(sent.message, 503);
  return { sentTo: sent.sentTo, minutes: sent.minutes };
});

route('post', '/settings/two-step-login/on/confirm', 'settings:edit', async (req) => {
  const checked = await loginServer.checkSwitchCode(req.admin.emp_id, typeof req.body.code === 'string' ? req.body.code.trim() : '');
  if (!checked.ok) {
    const err = new InputError(checked.message);
    if (checked.restart) err.code = 'code_restart';
    throw err;
  }
  return setTwoStep(req, 'on', 'turned on with a code e-mailed to this admin');
});

// Lead sheet: which spreadsheet an ID points to (read only: its title and tab names, nothing is written). For the
// "Test connection" button; works whether or not the sync is switched on (GSHEET_ENABLED).
route('get', '/settings/gsheet-check', 'settings:view', async (req) => {
  const checked = settingRules.checkSetting('gsheet_spreadsheet_id', String(req.query.id || ''));
  if (!checked.value) throw new InputError('No sheet ID to test');
  if (checked.error) throw new InputError(checked.error);
  const info = await gsheet.sheetInfo(checked.value);
  return { ...info, syncEnabled: process.env.GSHEET_ENABLED === 'true' };
});

// Share picture / About photo: upload -> generated files under /media, the setting holds the path.
route('post', '/settings/:key/image', 'settings:edit', async (req) => {
  const save = IMAGE_SETTINGS[req.params.key];
  if (!save) throw new InputError('This setting takes no picture', 404);
  if (!req.file) throw new InputError('Choose a picture');
  const saved = await save(req.file.buffer);
  const before = await tx(async (q) => {
    const [[row]] = await q.query('SELECT setting_key, setting_value FROM site_settings WHERE setting_key = ?', [req.params.key]);
    if (!row) throw new InputError('Unknown setting', 404);
    await q.query('UPDATE site_settings SET setting_value = ?, updated_by = ? WHERE setting_key = ?', [saved.file_name, by(req), row.setting_key]);
    await audit(q, { empId: by(req), action: 'update', entity: 'setting', entityId: row.setting_key, before: { value: row.setting_value }, after: { value: saved.file_name } });
    return row.setting_value;
  });
  if (before !== saved.file_name) media.removeSettingImage(before);
  return { ...saved, original_bytes: req.file.size };
}, { content: true, before: [upload(8)] });

// Mail logo in admin Settings: the built-in logo (preview when mail_logo_url is empty), the check state, and a
// test mail through the outbox (MAIL_TEST_TO outside production, the signed-in admin's own e-mail in production).
router.get('/admin/mail-logo/builtin.png', ...declare('get', '/mail-logo/builtin.png', 'settings:view'), (req, res) => {
  res.type('png').set('Cache-Control', 'private, max-age=300').sendFile(path.join(__dirname, 'mail-logo.png'));
});

route('get', '/mail-logo', 'settings:view', async () => logoCheck.status());

route('post', '/mail-logo/test-mail', 'settings:edit', async (req) => {
  let to;
  if (process.env.NODE_ENV === 'production') {
    const [[emp]] = await db.query(`SELECT emp_mail_id FROM staff WHERE emp_id = ?`, [req.admin.emp_id]);
    to = emp && emp.emp_mail_id;
    if (!to) throw new InputError('Your staff record has no e-mail address');
  } else {
    to = (process.env.MAIL_TEST_TO || '').trim();
    if (!to) throw new InputError('MAIL_TEST_TO is not set in this server\'s .env, so a test mail has nowhere to go');
  }
  const [[company]] = await db.query("SELECT setting_value FROM site_settings WHERE setting_key = 'company_name'");
  const [[setting]] = await db.query("SELECT setting_value FROM site_settings WHERE setting_key = 'mail_logo_url'");
  const url = logoCheck.usableUrl(setting && setting.setting_value);
  const m = mailer.renderLogoTest({ logo: url ? 'url' : 'builtin', url, companyName: company ? company.setting_value : '' });
  // Not due for a minute: the worker pass leaves it alone, sendMailNow sends it now.
  const [ins] = await db.query(
    `INSERT INTO mail_outbox (to_email, subject, html_body, text_body, purpose, next_attempt_at)
     VALUES (?, ?, ?, ?, 'logo_test', NOW() + INTERVAL 1 MINUTE)`,
    [to, m.subject, m.html, m.text]
  );
  const r = await outboxWorker.sendMailNow(ins.insertId);
  if (r.status !== 'sent') {
    // A test that did not go out now is not retried later.
    await db.query("UPDATE mail_outbox SET status = 'cancelled', last_error = ? WHERE mail_id = ?", [String(r.error || r.reason || r.status).slice(0, 500), ins.insertId]);
    const why = r.status === 'off' ? (process.env.MAIL_ENABLED !== 'true' ? 'e-mail is switched off on this server' : r.reason) : r.error;
    throw new InputError(`Test mail not sent: ${why}`, 503);
  }
  return { to, logo: url ? 'url' : 'builtin', mail_id: ins.insertId, provider_id: r.providerId };
});

// The person (phase 25: dFresh's own staff table, no dAdmin): name, e-mail, active, photo, job title and department
// (plain text). no_staff_record = an admin user with no staff row (should not happen; shown so it gets fixed).
const USER_SELECT = `SELECT a.emp_id, a.role_id, r.name AS role_name, r.is_builtin, a.is_active, a.pending_add, a.left_by,
  DATE_FORMAT(CONVERT_TZ(a.left_at, '+00:00', '+05:30'), '%Y-%m-%d') AS left_on, a.notify_email, a.created_by, a.created_at,
  TRIM(CONCAT(COALESCE(e.emp_first_name, ''), ' ', COALESCE(e.emp_last_name, ''))) AS name, e.emp_mail_id AS email,
  e.job_position, e.emp_department, e.emp_profile_img AS photo,
  (e.emp_id IS NOT NULL AND (e.deleted_time IS NOT NULL OR e.active <> 1)) AS left_company,
  e.emp_id IS NULL AS no_staff_record
  FROM admin_users a LEFT JOIN roles r ON r.role_id = a.role_id LEFT JOIN staff e ON e.emp_id = a.emp_id`;
async function roleExists(q, roleId) {
  const [[r]] = await q.query('SELECT role_id, name FROM roles WHERE role_id = ?', [Number(roleId)]);
  return r || null;
}

/**
 * phase 13 (v23 0.14, 0.35): before someone is marked as left, what they own goes to someone else: their customers,
 * open enquiries and open follow-ups (body.hand_over_to), the godowns they are in charge of (body.in_charge_to, someone
 * who works there); their leave ends and nobody stands in for them any more, nor do they stand in for anyone.
 * Refused (409, with what needs someone) until the takers are chosen. -> what moved
 */
/**
 * phase 19 (v23 Y11): a role change away from Edit on Customers hands over the same way as leaving: their customers,
 * open enquiries and open follow-ups go to body.hand_over_to (refused, field hand_over_to, until chosen) -> what moved
 */
async function handOverSales(q, empId, body) {
  const [[c]] = await q.query('SELECT COUNT(*) AS n FROM customers WHERE owner_emp_id = ? AND merged_into IS NULL', [empId]);
  const [[l]] = await q.query("SELECT COUNT(*) AS n FROM leads WHERE assigned_to = ? AND status IN ('new', 'contacted', 'qualified')", [empId]);
  const [[f]] = await q.query("SELECT COUNT(*) AS n FROM follow_ups WHERE assignee = ? AND status = 'open'", [empId]);
  if (!Number(c.n) && !Number(l.n) && !Number(f.n)) return null;
  const t = (await approvals.people(q)).find((x) => x.emp_id === String(body.hand_over_to || '') && x.active && !x.pending && x.emp_id !== empId);
  if (!t) {
    const e = new InputError(`Hand over first: ${c.n} customer(s), ${l.n} open enquiries and ${f.n} open follow-up(s) are on them, and the new role cannot keep customers. Choose who takes over.`, 409);
    e.code = 'fields'; e.fields = { hand_over_to: 'Choose who takes over their customers and enquiries.' }; throw e;
  }
  await q.query('UPDATE customers SET owner_emp_id = ? WHERE owner_emp_id = ?', [t.emp_id, empId]);
  await q.query("UPDATE leads SET assigned_to = ? WHERE assigned_to = ? AND status IN ('new', 'contacted', 'qualified')", [t.emp_id, empId]);
  await q.query("UPDATE follow_ups SET assignee = ? WHERE assignee = ? AND status = 'open'", [t.emp_id, empId]);
  return { customers: Number(c.n), enquiries: Number(l.n), follow_ups: Number(f.n), to: t.emp_id, to_name: t.name };
}
async function handOver(q, empId, body, byEmp) {
  const [[c]] = await q.query('SELECT COUNT(*) AS n FROM customers WHERE owner_emp_id = ?', [empId]);
  const [[l]] = await q.query("SELECT COUNT(*) AS n FROM leads WHERE assigned_to = ? AND status IN ('new', 'contacted', 'qualified')", [empId]);
  const [[f]] = await q.query("SELECT COUNT(*) AS n FROM follow_ups WHERE assignee = ? AND status = 'open'", [empId]);
  const [gs] = await q.query('SELECT location_id, name FROM locations WHERE in_charge = ? AND is_active = 1', [empId]);
  const owns = Number(c.n) + Number(l.n) + Number(f.n);
  const people = await approvals.people(q);
  const taker = async (id, what) => {
    const p = people.find((x) => x.emp_id === String(id || '') && x.active && !x.pending);
    if (!p || p.emp_id === empId) throw new InputError(`${what}: choose an active member of staff`, 409);
    return p;
  };
  const need = [owns ? `${c.n} customer(s), ${l.n} open enquiries and ${f.n} open follow-up(s) need someone (Hand over to)` : '',
    gs.length ? `${gs.map((g) => g.name).join(', ')} need(s) a new person in charge` : ''].filter(Boolean);
  if ((owns && !body.hand_over_to) || (gs.length && !body.in_charge_to)) throw new InputError(`Hand over first: ${need.join('; ')}.`, 409);
  const out = { customers: Number(c.n), enquiries: Number(l.n), follow_ups: Number(f.n), godowns: gs.map((g) => g.name) };
  if (owns) {
    const t = await taker(body.hand_over_to, 'Hand over to');
    await q.query('UPDATE customers SET owner_emp_id = ? WHERE owner_emp_id = ?', [t.emp_id, empId]);
    await q.query("UPDATE leads SET assigned_to = ? WHERE assigned_to = ? AND status IN ('new', 'contacted', 'qualified')", [t.emp_id, empId]);
    await q.query("UPDATE follow_ups SET assignee = ? WHERE assignee = ? AND status = 'open'", [t.emp_id, empId]);
    out.to = t.emp_id;
  }
  if (gs.length) {
    const t = await taker(body.in_charge_to, 'In charge');
    const notThere = gs.filter((g) => !approvalEngine.worksAt(t, g.location_id));
    if (notThere.length) throw new InputError(`In charge: ${t.name} does not work at ${notThere.map((g) => g.name).join(', ')}`, 409);
    await q.query('UPDATE locations SET in_charge = ? WHERE in_charge = ? AND is_active = 1', [t.emp_id, empId]);
    out.in_charge_to = t.emp_id;
  }
  // their leave ends; nobody stands in for them, and they stand in for nobody
  await q.query('UPDATE admin_users SET leave_from = NULL, leave_to = NULL, stand_in = NULL, leave_set_by = NULL WHERE emp_id = ?', [empId]);
  const [[si]] = await q.query('SELECT COUNT(*) AS n FROM admin_users WHERE stand_in = ?', [empId]);
  await q.query('UPDATE admin_users SET stand_in = NULL WHERE stand_in = ?', [empId]);
  out.stand_ins_ended = Number(si.n);
  await audit(q, { empId: byEmp, action: 'hand_over', entity: 'admin_user', entityId: empId, after: out });
  return out;
}

/** a person's name from the staff table, else the emp_id */
async function empName(q, empId) {
  const [[e]] = await q.query(`SELECT emp_first_name, emp_last_name FROM staff WHERE emp_id = ?`, [empId]);
  return (e && [e.emp_first_name, e.emp_last_name].filter(Boolean).join(' ')) || empId;
}
// A photo the browser can show: a URL or an image data URL of a sane size, else none (initials instead).
const photoOf = (v) => (typeof v === 'string' && (/^https?:\/\//.test(v) || (/^data:image\//.test(v) && v.length < 300000)) ? v : null);
// job title and department are plain text in the staff table (phase 25)
function withNames(rows) {
  return rows.map(({ job_position: job, emp_department: dept, photo, ...r }) => ({
    ...r, designation: job || null, department: dept || null, photo: photoOf(photo),
    left_company: Number(r.left_company) === 1, no_staff_record: Number(r.no_staff_record) === 1,
  }));
}
// Active users with the Admin role whose staff record is still active (the ones who can actually sign in).
async function activeAdmins(q, exceptEmpId) {
  const [[r]] = await q.query(
    `SELECT COUNT(*) AS n FROM admin_users a JOIN staff e ON e.emp_id = a.emp_id AND e.deleted_time IS NULL AND e.active = 1
      WHERE a.is_active = 1 AND a.role_id IN (?, ?) AND a.emp_id <> ?`, [permissions.ADMIN_ROLE_ID, permissions.SUPERADMIN_ROLE_ID, exceptEmpId || '']
  );
  return Number(r.n);
}

// The Add picker: people in the staff table who have no admin access (any more), by name or emp_id.
route('get', '/users/employees', 'users:create', async (req) => {
  const term = String(req.query.q || '').trim().slice(0, 60);
  const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const [rows] = await db.query(
    `SELECT e.emp_id, TRIM(CONCAT(COALESCE(e.emp_first_name, ''), ' ', COALESCE(e.emp_last_name, ''))) AS name,
            e.emp_mail_id AS email, e.job_position, e.emp_department, e.emp_profile_img AS photo, 0 AS left_company, 0 AS no_staff_record
       FROM staff e
      WHERE e.deleted_time IS NULL AND e.active = 1
        AND NOT EXISTS (SELECT 1 FROM admin_users a WHERE a.emp_id = e.emp_id)
        AND (? = '' OR e.emp_id LIKE ? OR CONCAT(COALESCE(e.emp_first_name, ''), ' ', COALESCE(e.emp_last_name, '')) LIKE ?)
      ORDER BY e.emp_first_name, e.emp_last_name LIMIT 20`,
    [term, like, like]
  );
  return withNames(rows).map(({ left_company: _l, no_staff_record: _n, ...r }) => r); // eslint-disable-line no-unused-vars
});

route('get', '/users', 'users:view', async () => {
  const [rows] = await db.query(`${USER_SELECT} ORDER BY a.is_active DESC, name, a.emp_id`);
  return withNames(rows);
});

// ---------------------------------------------------------------- phase 25: dFresh's own staff records
const bcrypt = require('bcryptjs');
const { indianMobile } = require('../shared/customerRules');
const PASS_MIN = 10;
const staffFail = (fields) => { const e = new InputError('Check the marked fields'); e.code = 'fields'; e.fields = fields; throw e; };
/** checks a person's details ({ first_name, last_name, email, mobile, job_position, department }); empId = theirs (unique checks) */
async function staffValues(q, b, empId, { creating = false } = {}) {
  const v = {}; const errs = {};
  const text = (k, max, col, required = false) => {
    if (!creating && !(k in b)) return;
    const t = String(b[k] ?? '').trim();
    if (required && !t) errs[k] = 'Required'; else if (t.length > max) errs[k] = `At most ${max} characters`; else v[col] = t || (required ? t : null);
  };
  text('first_name', 100, 'emp_first_name', true);
  if (creating || 'last_name' in b) v.emp_last_name = String(b.last_name ?? '').trim().slice(0, 100);
  text('job_position', 100, 'job_position');
  text('department', 100, 'emp_department');
  if (creating || 'email' in b) {
    const m = String(b.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(m) || m.length > 150) errs.email = 'A work e-mail (they sign in with it)';
    else {
      const [[t]] = await q.query('SELECT emp_id FROM staff WHERE LOWER(emp_mail_id) = ? AND emp_id <> ?', [m, empId]);
      if (t) errs.email = `${t.emp_id} already signs in with this e-mail`; else v.emp_mail_id = m;
    }
  }
  if (creating || 'mobile' in b) {
    const raw = String(b.mobile || '').trim();
    if (!raw) v.emp_mobile_no = null;
    else {
      const m = indianMobile(raw);
      if (!m) errs.mobile = 'An Indian mobile number (10 digits)';
      else {
        const digits = m.replace(/\D/g, '').slice(-10);
        const [[t]] = await q.query("SELECT emp_id FROM staff WHERE RIGHT(REGEXP_REPLACE(emp_mobile_no, '[^0-9]', ''), 10) = ? AND emp_id <> ?", [digits, empId]);
        if (t) errs.mobile = `${t.emp_id} already has this mobile`; else v.emp_mobile_no = digits;
      }
    }
  }
  if (Object.keys(errs).length) staffFail(errs);
  return v;
}
function passwordProblem(pw) {
  const s = String(pw || '');
  if (s.length < PASS_MIN) return `At least ${PASS_MIN} characters`;
  if (s.length > 200) return 'At most 200 characters';
  if (!/[A-Za-z]/.test(s) || !/[0-9]/.test(s)) return 'Use letters and numbers';
  return '';
}
async function createStaff(q, empId, person, byEmp) {
  const v = await staffValues(q, person, empId, { creating: true });
  const why = passwordProblem(person.password);
  if (why) staffFail({ password: why });
  const hash = await bcrypt.hash(String(person.password), 10);
  await q.query(`INSERT INTO staff (emp_id, emp_first_name, emp_last_name, emp_mail_id, emp_mobile_no, job_position, emp_department, account_pass, pass_changed_at, source, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), 'dfresh', ?)`,
    [empId, v.emp_first_name, v.emp_last_name || '', v.emp_mail_id, v.emp_mobile_no || null, v.job_position || null, v.emp_department || null, hash, byEmp]);
  await audit(q, { empId: byEmp, action: 'create', entity: 'staff', entityId: empId, after: { ...v, password: 'set' } });
}
/** who may change this person's details or password: themselves, or someone their row lets (the Staff page's rules) */
async function staffTarget(q, req) {
  const list = await approvals.people(q);
  const me = list.find((x) => x.emp_id === req.admin.emp_id);
  const target = list.find((x) => x.emp_id === req.params.empId);
  if (!target) throw new InputError('Not a member of staff', 404);
  const why = foundation.rowProblem(me, target, { leaveOnly: true }); // '' for oneself
  if (why) throw new InputError(why, 403);
  return { me, target, self: target.emp_id === me.emp_id };
}
// details: name, e-mail (the sign-in name), mobile, job title, department
route('get', '/users/:empId/details', 'any', async (req) => {
  const self = req.params.empId === req.admin.emp_id;
  if (!self && !canDo(req, 'users', 'view')) throw new InputError('This needs view on Users and security', 403);
  const [[r]] = await db.query('SELECT emp_id, emp_first_name, emp_last_name, emp_mail_id, emp_mobile_no, job_position, emp_department, pass_changed_at FROM staff WHERE emp_id = ?', [req.params.empId]);
  if (!r) throw new InputError('No staff record', 404);
  return { emp_id: r.emp_id, first_name: r.emp_first_name, last_name: r.emp_last_name, email: r.emp_mail_id, mobile: r.emp_mobile_no || '',
    job_position: r.job_position || '', department: r.emp_department || '', pass_changed_at: r.pass_changed_at };
});
route('put', '/users/:empId/details', 'any', async (req) => tx(async (q) => {
  const { self } = await staffTarget(q, req);
  if (!self && !canDo(req, 'users', 'edit')) throw new InputError('This needs edit on Users and security', 403);
  const [[before]] = await q.query('SELECT emp_first_name, emp_last_name, emp_mail_id, emp_mobile_no, job_position, emp_department FROM staff WHERE emp_id = ? FOR UPDATE', [req.params.empId]);
  if (!before) throw new InputError('No staff record', 404);
  const v = await staffValues(q, req.body || {}, req.params.empId);
  const changed = Object.fromEntries(Object.entries(v).filter(([k, x]) => (x ?? null) !== (before[k] ?? null)));
  if (Object.keys(changed).length) {
    await q.query(`UPDATE staff SET ${Object.keys(changed).map((k) => `${k} = ?`).join(', ')}, updated_by = ? WHERE emp_id = ?`, [...Object.values(changed), by(req), req.params.empId]);
    await audit(q, { empId: by(req), action: 'update', entity: 'staff', entityId: req.params.empId, before: Object.fromEntries(Object.keys(changed).map((k) => [k, before[k]])), after: changed });
  }
  const [[after]] = await q.query(`${USER_SELECT} WHERE a.emp_id = ?`, [req.params.empId]);
  return { ...withNames([after])[0], changed: Object.keys(changed) };
}));
// a new password: oneself (with the current one) or someone above them; every open session of that person ends
route('post', '/users/:empId/password', 'any', async (req) => tx(async (q) => {
  const { self } = await staffTarget(q, req);
  if (!self && !canDo(req, 'users', 'edit')) throw new InputError('This needs edit on Users and security', 403);
  const b = req.body || {};
  const [[row]] = await q.query('SELECT account_pass FROM staff WHERE emp_id = ? FOR UPDATE', [req.params.empId]);
  if (!row) throw new InputError('No staff record', 404);
  if (self && !(row.account_pass && await bcrypt.compare(String(b.current_password || ''), row.account_pass))) staffFail({ current_password: 'Not your current password' });
  const why = passwordProblem(b.password);
  if (why) staffFail({ password: why });
  if (row.account_pass && await bcrypt.compare(String(b.password), row.account_pass)) staffFail({ password: 'That is the current password' });
  await q.query('UPDATE staff SET account_pass = ?, pass_changed_at = UTC_TIMESTAMP(), updated_by = ? WHERE emp_id = ?', [await bcrypt.hash(String(b.password), 10), by(req), req.params.empId]);
  await auth.revokeSessions(q, req.params.empId, by(req));
  await audit(q, { empId: by(req), action: 'password', entity: 'staff', entityId: req.params.empId, after: { by_self: self } });
  return { saved: true, signed_out: true, self };
}));

route('post', '/users', 'users:create', async (req) => tx(async (q) => {
  const empId = str(req.body.emp_id, 20);
  if (!empId || !/^[A-Za-z0-9_-]{1,20}$/.test(empId)) throw new InputError('emp_id like DZIND148');
  const role = await roleExists(q, req.body.role_id);
  if (!role) throw new InputError('Choose a role');
  // phase 25: someone already in the staff table, or a new person created here with their details and first password
  let [[emp]] = await q.query('SELECT emp_id, active, deleted_time FROM staff WHERE emp_id = ? FOR UPDATE', [empId]);
  if (emp && (!Number(emp.active) || emp.deleted_time)) throw new InputError(`${empId} has left the company (staff record inactive)`);
  if (!emp) {
    const person = req.body.person && typeof req.body.person === 'object' ? req.body.person : null;
    if (!person) throw new InputError(`${empId} is not in dFresh staff yet: give their name, e-mail and a first password`);
    await createStaff(q, empId, person, by(req));
    emp = { emp_id: empId };
  }
  const [[already]] = await q.query('SELECT emp_id FROM admin_users WHERE emp_id = ?', [emp.emp_id]);
  if (already) throw new InputError(`${emp.emp_id} is already a dFresh admin user`);
  const giveWhy = await foundation.roleGiveProblem(q, req.admin, role.role_id); // phase 12a: nobody gives a role above their own
  if (giveWhy) throw new InputError(giveWhy, 403);
  // a new person works where the person adding them works (every godown, or their godowns); Staff changes it
  const allG = req.admin.godowns === 'ALL';
  // phase 12b: someone who can sign (an Approve right, a limit, See cost) waits for a second Admin, inactive until then
  const info = await foundation.roleInfo(q, role.role_id);
  const waits = foundation.signs(info, info.limit);
  await q.query("INSERT INTO admin_users (emp_id, role, role_id, godowns_all, is_active, pending_add, created_by) VALUES (?, 'viewer', ?, ?, ?, ?, ?)",
    [emp.emp_id, role.role_id, allG ? 1 : 0, waits ? 0 : 1, waits ? 1 : 0, by(req)]);
  if (!allG) for (const g of req.admin.godowns) await q.query('INSERT INTO admin_user_godowns (emp_id, godown_id) VALUES (?, ?)', [emp.emp_id, g]);
  let waiting = null;
  if (waits) {
    const nm = await empName(q, emp.emp_id);
    waiting = (await secondAdmin.ask(q, { t: 'staffadd', dk: `staffadd:${emp.emp_id}`, payload: { emp_id: emp.emp_id },
      summary: `Give ${nm} access as ${info.name} at ${allG ? 'every godown' : 'your godowns'}, signs up to ${approvalEngine.limitText(info.limit)}` }, by(req))).message;
  }
  const [[after]] = await q.query(`${USER_SELECT} WHERE a.emp_id = ?`, [emp.emp_id]);
  await audit(q, { empId: by(req), action: 'create', entity: 'admin_user', entityId: emp.emp_id, after: { role: after.role_name, is_active: after.is_active, waiting_for_second_admin: waits } });
  return { ...withNames([after])[0], waiting };
}), { status: 201 });

route('put', '/users/:empId', 'users:edit', async (req) => tx(async (q) => {
  const [[before]] = await q.query(`${USER_SELECT} WHERE a.emp_id = ?`, [req.params.empId]);
  if (!before) throw new InputError('Not a dFresh admin user', 404);
  const set = {};
  if ('role_id' in req.body) {
    const role = await roleExists(q, req.body.role_id);
    if (!role) throw new InputError('Choose a role');
    set.role_id = role.role_id;
  }
  if ('is_active' in req.body) set.is_active = entities.coerce('is_active', { type: 'bool' }, req.body.is_active);
  if ('notify_email' in req.body) { // staff notification mails go here; empty = their work e-mail
    const m = String(req.body.notify_email || '').trim().toLowerCase();
    if (m && (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test(m) || m.length > 150)) throw new InputError('A plain e-mail address, or empty for the work e-mail');
    set.notify_email = m || null;
  }
  if (!Object.keys(set).length) throw new InputError('Nothing to change');
  // phase 12b: someone waiting to be added (or brought back) is decided in Approvals, never here (v23 N1)
  if (Number(before.pending_add) === 1 && 'is_active' in set) throw new InputError('Waiting for a second Admin: decide it in Approvals', 409);
  // phase 12a: a role or active change follows the Staff rules (foundation.js): who may change whom, nobody gives more
  if ((set.role_id && set.role_id !== before.role_id) || 'is_active' in set) {
    const target = (await approvals.people(q)).find((p) => p.emp_id === before.emp_id);
    const rowWhy = target && before.emp_id !== by(req) ? foundation.rowProblem(req.admin, target) : '';
    if (rowWhy) throw new InputError(rowWhy, 403);
    const giveWhy = set.role_id && set.role_id !== before.role_id ? await foundation.roleGiveProblem(q, req.admin, set.role_id) : '';
    if (giveWhy) throw new InputError(giveWhy, 403);
  }
  // nobody changes their own role or switches themselves off (ask another Admin)
  if (before.emp_id === by(req) && (set.is_active === 0 || (set.role_id && set.role_id !== before.role_id))) {
    throw new InputError('You cannot change your own role or deactivate yourself (ask another Admin)', 403);
  }
  // there must always be at least one active Admin who can sign in
  const losesAdmin = permissions.isAdminRole(before.role_id) && Number(before.is_active) === 1
    && (set.is_active === 0 || (set.role_id && !permissions.isAdminRole(set.role_id)));
  if (losesAdmin && (await activeAdmins(q, before.emp_id)) === 0) {
    throw new InputError('There must always be at least one active Admin. Make someone else Admin first.', 409);
  }
  // phase 12b: a role that signs more, or taking the Admin role away, waits for a second Admin; so does bringing back
  // someone who can sign. Marking someone as left records when and by whom (an override never uses it at once).
  const waiting = [];
  if (set.role_id && set.role_id !== before.role_id) {
    const now = await foundation.roleInfo(q, before.role_id);
    const next = await foundation.roleInfo(q, set.role_id);
    const demote = permissions.isAdminRole(before.role_id) && !permissions.isAdminRole(set.role_id);
    if (foundation.roleWider(now, next) || demote) {
      waiting.push((await secondAdmin.ask(q, { t: 'staffrole', dk: `staffrole:role:${before.emp_id}`, payload: { emp_id: before.emp_id, role_id: set.role_id },
        summary: `${before.name || before.emp_id}: role ${now.name} to ${next.name}${demote ? ' (takes the Admin role away)' : ''}` }, by(req))).message);
      delete set.role_id;
    }
  }
  // The Super admin brings a person back at once (the remedy when the other Admin was marked as left: nobody else could
  // sign it), only as they were: their role, limit and godowns stay as they left them; anything wider still waits.
  let superBack = false;
  if (set.is_active === 1 && Number(before.is_active) === 0) {
    const info = await foundation.roleInfo(q, set.role_id || before.role_id);
    const [[lim]] = await q.query('SELECT limit_kind, limit_amount FROM admin_users WHERE emp_id = ?', [before.emp_id]);
    const own = lim.limit_kind === 'role' ? info.limit : { kind: lim.limit_kind, amount: lim.limit_amount === null ? null : Number(lim.limit_amount) };
    superBack = Number(req.admin.role_id) === permissions.SUPERADMIN_ROLE_ID && foundation.signs(info, own);
    if (foundation.signs(info, own) && !superBack) {
      await q.query('UPDATE admin_users SET pending_add = 1 WHERE emp_id = ?', [before.emp_id]);
      waiting.push((await secondAdmin.ask(q, { t: 'staffback', dk: `staffback:${before.emp_id}`, payload: { emp_id: before.emp_id },
        summary: `Bring back ${before.name || before.emp_id} as ${info.name}, signs up to ${approvalEngine.limitText(own)}` }, by(req))).message);
      delete set.is_active;
    } else { set.left_at = null; set.left_by = null; }
  }
  let handedOver = null;
  if (set.is_active === 0 && Number(before.is_active) === 1) {
    set.left_at = new Date(); set.left_by = by(req);
    handedOver = await handOver(q, before.emp_id, req.body || {}, by(req));
  } else if (set.role_id && Number(set.role_id) !== Number(before.role_id)) {
    const next = await foundation.roleInfo(q, set.role_id);
    if (next && !permissions.can(next.perms, 'customers', 'edit')) handedOver = await handOverSales(q, before.emp_id, req.body || {});
  }
  if (Object.keys(set).length) await q.query(`UPDATE admin_users SET ${Object.keys(set).map((c) => `${c} = ?`).join(', ')} WHERE emp_id = ?`, [...Object.values(set), before.emp_id]);
  if (superBack) { // every Admin is told at once
    const back = await empName(q, before.emp_id);
    const [[now]] = await q.query('SELECT r.name AS role_name, a.limit_kind, a.limit_amount, a.godowns_all FROM admin_users a JOIN roles r ON r.role_id = a.role_id WHERE a.emp_id = ?', [before.emp_id]);
    await notifications.adminAlert(q, { subject: `${back} brought back by the Super admin`, ref: `back ${before.emp_id}`, by: by(req),
      body: `${await empName(q, by(req))} (Super admin) brought ${back} back at once, as before they left: ${now.role_name}, limit ${now.limit_kind === 'role' ? 'role default' : now.limit_kind === 'amount' ? `Rs ${Number(now.limit_amount)}` : now.limit_kind}, ${Number(now.godowns_all) ? 'every godown' : 'their godowns'}. Anything wider waits for a second Admin.` });
  }
  if (set.is_active === 0 && !permissions.isAdminRole(before.role_id)) { // phase 23: anyone marked as left shows in Admins' alerts (the e-mail is for an Admin only, as before)
    await alerts.record(q, { kind: 'staff_left', title: `${await empName(q, before.emp_id)} marked as left`, body: `${await empName(q, by(req))} marked ${await empName(q, before.emp_id)} (${before.role_name}) as left; their open work was handed over.`, ref: `left ${before.emp_id}`, link: '/admin/staff' }, by(req));
  }
  if (set.is_active === 0 && permissions.isAdminRole(before.role_id)) { // every Admin is told at once
    const gone = await empName(q, before.emp_id);
    const marker = await empName(q, by(req));
    await notifications.adminAlert(q, { subject: `${gone} marked as left`, ref: `left ${before.emp_id}`, by: by(req),
      body: `${marker} marked ${gone} (${before.role_name}) as left. An override by ${marker} cannot use this absence for 7 days; anyone else's after 2 days.` });
  }
  const [[after]] = await q.query(`${USER_SELECT} WHERE a.emp_id = ?`, [before.emp_id]);
  const action = set.role_id && set.role_id !== before.role_id ? 'role_change' : set.is_active === 0 ? 'deactivate' : set.is_active === 1 ? 'reactivate' : 'update';
  await audit(q, { empId: by(req), action, entity: 'admin_user', entityId: before.emp_id, before: { role: before.role_name, is_active: before.is_active, notify_email: before.notify_email },
    after: { role: after.role_name, is_active: after.is_active, notify_email: after.notify_email, ...(waiting.length ? { waiting } : {}), ...(superBack ? { brought_back_by_super_admin: true } : {}) } });
  return { ...withNames([after])[0], waiting, handed_over: handedOver };
}));

// Audit log (phase 13, v23): filters Screen, person ("Everybody"), From / To (India dates) and search. Who sees which rows
// is decided in audit.js (scopeOf, screensFor): Super admin and Admin everything; View on Audit log = the screens of the
// sections the role may view, never Company; GET /audit/mine = anyone signed in, their own changes only. Export CSV is
// for the Super admin and Admin: exactly the filtered rows, and the export itself is a row of the log.
const auditRead = require('./audit');
const AUDIT_DAY = /^\d{4}-\d{2}-\d{2}$/;
function auditWhere(req, scope) {
  const sc = auditRead.screenCase();
  const where = [];
  const args = [];
  const qv = (k, max = 80) => (typeof req.query[k] === 'string' && req.query[k].trim() ? req.query[k].trim().slice(0, max) : null);
  if (scope === 'own') { where.push('emp_id = ?'); args.push(by(req)); }
  if (scope === 'sections') { where.push(`${sc.sql} IN (?)`); args.push(...sc.args, auditRead.screensFor(req.admin, scope).map((s) => s.key)); }
  if (qv('screen')) { where.push(`${sc.sql} = ?`); args.push(...sc.args, qv('screen', 40)); }
  if (scope !== 'own' && qv('emp')) { where.push('emp_id = ?'); args.push(qv('emp', 20)); }
  if (qv('entity')) { where.push('entity_type = ?'); args.push(qv('entity', 40)); }
  if (qv('id')) { where.push('entity_id = ?'); args.push(qv('id')); }
  if (qv('action')) { where.push('action = ?'); args.push(qv('action', 40)); }
  const from = qv('from', 10);
  const to = qv('to', 10);
  for (const [k, v] of [['From', from], ['To', to]]) if (v && !AUDIT_DAY.test(v)) throw new InputError(`${k}: a date as YYYY-MM-DD`);
  if (from && to && from > to) throw new InputError('From is after To');
  // created_at is UTC; the dates are India days (00:00 IST = 18:30 UTC the day before)
  if (from) { where.push('created_at >= CAST(? AS DATETIME) - INTERVAL 330 MINUTE'); args.push(`${from} 00:00:00`); }
  if (to) { where.push('created_at < CAST(? AS DATETIME) + INTERVAL 1 DAY - INTERVAL 330 MINUTE'); args.push(`${to} 00:00:00`); }
  if (qv('q')) {
    where.push("CONCAT_WS(' ', action, entity_type, entity_id, CAST(before_json AS CHAR) COLLATE utf8mb4_unicode_ci, CAST(after_json AS CHAR) COLLATE utf8mb4_unicode_ci) LIKE ?");
    args.push(`%${qv('q').replace(/[%_\\]/g, (x) => `\\${x}`)}%`);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args, from, to };
}
/** emp_id -> name from the staff table; the emp_id itself when nobody has it */
async function auditNames(ids) {
  const out = new Map();
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return out;
  try {
    const [rows] = await db.query(`SELECT emp_id, TRIM(CONCAT(COALESCE(emp_first_name, ''), ' ', COALESCE(emp_last_name, ''))) AS name
      FROM staff WHERE emp_id IN (?)`, [list]);
    for (const r of rows) if (r.name) out.set(r.emp_id, r.name);
  } catch (err) {
    if (!/denied|ER_TABLEACCESS|ER_NO_SUCH_TABLE/i.test(`${err.code} ${err.message}`)) throw err;
  }
  return out;
}
const auditShape = (r, names, max) => {
  const s = auditRead.SCREEN[r.screen] || auditRead.SCREEN.other;
  return { audit_id: r.audit_id, created_at: r.created_at, emp_id: r.emp_id, who: names.get(r.emp_id) || r.emp_id, screen: s.key, screen_label: s.label,
    action: r.action, entity_type: r.entity_type, entity_id: r.entity_id, changes: auditRead.changesOf(r, max) };
};
async function auditList(req, scope) {
  const pg = page(req);
  const w = auditWhere(req, scope);
  const sc = auditRead.screenCase();
  const [rows] = await db.query(
    `SELECT audit_id, emp_id, action, entity_type, entity_id, before_json, after_json, created_at, ${sc.sql} AS screen FROM audit_log ${w.sql}
      ORDER BY audit_id DESC LIMIT ? OFFSET ?`, [...sc.args, ...w.args, pg.limit, pg.offset]);
  const [[c]] = await db.query(`SELECT COUNT(*) AS n FROM audit_log ${w.sql}`, w.args);
  let people = null;
  if (scope !== 'own') { // the "Everybody" list: every admin user and everybody who is in the log
    const [users] = await db.query('SELECT emp_id FROM admin_users');
    const [inLog] = await db.query('SELECT DISTINCT emp_id FROM audit_log');
    people = [...new Set([...users, ...inLog].map((x) => x.emp_id))];
  }
  const names = await auditNames([...rows.map((r) => r.emp_id), ...(people || []), by(req)]);
  return {
    scope, rows: rows.map((r) => auditShape(r, names, 300)), total: Number(c.n), page: pg.page, limit: pg.limit, today: pricing.istToday(),
    screens: auditRead.screensFor(req.admin, scope).map((s) => ({ key: s.key, label: s.label })),
    people: people && people.map((id) => ({ emp_id: id, name: names.get(id) || id })).sort((a, b) => a.name.localeCompare(b.name)),
    me: { emp_id: by(req), name: names.get(by(req)) || by(req) }, can_export: scope === 'all',
  };
}
route('get', '/audit', 'audit:view', async (req) => auditList(req, auditRead.scopeOf(req.admin)));
route('get', '/audit/mine', 'any', async (req) => auditList(req, 'own'));
route('get', '/audit/export.csv', 'audit:view', async (req, res) => {
  if (auditRead.scopeOf(req.admin) !== 'all') throw new InputError('Only the Super admin or an Admin exports the audit log', 403);
  const w = auditWhere(req, 'all');
  const sc = auditRead.screenCase();
  const [rows] = await db.query(
    `SELECT audit_id, emp_id, action, entity_type, entity_id, before_json, after_json, created_at, ${sc.sql} AS screen FROM audit_log ${w.sql}
      ORDER BY audit_id DESC LIMIT 100000`, [...sc.args, ...w.args]);
  const names = await auditNames(rows.map((r) => r.emp_id));
  const side = (ch, k) => ch.filter((x) => x[k] !== null).map((x) => (x.field ? `${x.field}: ${x[k]}` : x[k])).join('; ');
  const body = csv.stringify([['when', 'who', 'employee_id', 'screen', 'what', 'on', 'from', 'to'], ...rows.map((r) => {
    const x = auditShape(r, names, 2000);
    return [theme.istStamp(r.created_at), x.who, x.emp_id, x.screen_label, `${x.action} ${x.entity_type}`, x.entity_id || '', side(x.changes, 'from'), side(x.changes, 'to')];
  })]);
  const today = pricing.istToday();
  const file = `dfresh-audit-log-${today}.csv`;
  const filters = Object.fromEntries(['screen', 'emp', 'q'].filter((k) => typeof req.query[k] === 'string' && req.query[k].trim()).map((k) => [k, String(req.query[k]).trim().slice(0, 80)]));
  await audit(null, { empId: by(req), action: 'export', entity: 'audit_log', after: { rows: rows.length, period: `${w.from || 'start'} to ${w.to || today}`, ...filters, file } });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${file}"`, 'Cache-Control': 'no-store' });
  res.send(body);
});

// Errors from any admin route: input / upload problems and DB constraint errors get a plain message.
// ---------------------------------------------------------------------------------------------
// Commerce DEMO (branch `commerce`, database dfresh_commerce only): SKUs (migration 20261021_commerce_04_catalogue.sql)
// ---------------------------------------------------------------------------------------------
route('get', '/commerce/skus', 'inventory:view', async () => {
  const [rows] = await db.query(
    `SELECT s.sku_code, s.product_id, s.size_label, s.is_active, s.packs_per_carton, p.track_batches,
            COALESCE(t.name, pt.name, s.product_id) AS name
       FROM skus s
       JOIN products p ON p.product_id = s.product_id
       LEFT JOIN product_translations t ON t.product_id = s.product_id AND t.lang_code = 'en'
       LEFT JOIN product_translations pt ON pt.product_id = p.variant_of AND pt.lang_code = 'en'
      ORDER BY s.sku_code`
  );
  return rows.map((r) => ({ ...r, packs_per_carton: Number(r.packs_per_carton) || 1, track_batches: Number(r.track_batches) === 1 }));
});

// Inventory (migration 20261021_commerce_05_stock.sql, logic in stock.js). Section "inventory": view = stock, batches,
// stock-ins, write-offs, counts, reorder list, movements; create = stock in, write-off request, start a count, record
// damaged / returned; edit = reorder levels, suppliers, count quantities and submit, Excel export; approve = decide
// write-offs and count differences (Approvals). Costs and stock value only for a role that can view Reports or
// Products and prices.
const SKU_NAME = `COALESCE(t.name, pt.name, s.product_id)`;
const SKU_JOIN = `JOIN products p ON p.product_id = s.product_id
       LEFT JOIN product_translations t ON t.product_id = s.product_id AND t.lang_code = 'en'
       LEFT JOIN product_translations pt ON pt.product_id = p.variant_of AND pt.lang_code = 'en'`;
const stock = require('./stock');
const seesCost = (req) => Boolean(req.admin && req.admin.seesCost); // the role's See cost (Admin > Roles)
const asStock = (e) => (e instanceof stock.StockError ? new InputError(e.message, e.status) : e);
/** the godowns a stock screen shows: the header picker's one, else every active godown the person works at */
async function stockGodowns(req) {
  const s = godowns.viewScope(req);
  return (await godowns.list(db)).filter((g) => g.is_active && (s === null || s.includes(g.godown_id)));
}

// Godowns (phase 12a): one row per godown and SKU (the screen groups or filters them); shelves good / hold / dmg /
// ret / rej / disp (stock.KIND_LABEL). Reorder levels are per godown (stock_levels.location_id).
route('get', '/commerce/stock', 'inventory:view', async (req) => {
  const cs = await commerceSettings.read(db);
  const gs = await stockGodowns(req);
  const cost = seesCost(req);
  const out = [];
  for (const g of gs) {
    const [rows] = await db.query(
      `SELECT s.sku_code, s.product_id, s.size_label, s.packs_per_carton, s.avg_cost, s.bin_location, p.category_key, p.track_batches, ${SKU_NAME} AS name,
              COALESCE(l.reorder_level, ?) AS reorder_level, COALESCE(l.reorder_qty, ?) AS reorder_qty,
              COALESCE(SUM(CASE WHEN m.stock_kind = 'hold' THEN m.delta END), 0) AS hold,
              COALESCE(SUM(CASE WHEN m.stock_kind = 'dmg' THEN m.delta END), 0) AS damaged,
              COALESCE(SUM(CASE WHEN m.stock_kind = 'ret' THEN m.delta END), 0) AS returned,
              COALESCE(SUM(CASE WHEN m.stock_kind = 'rej' THEN m.delta END), 0) AS rejected,
              COALESCE(SUM(CASE WHEN m.stock_kind = 'disp' THEN m.delta END), 0) AS display,
              MAX(m.created_at) AS last_move,
              (SELECT COUNT(DISTINCT b.batch_id) FROM batches b JOIN stock_movements bm ON bm.batch_id = b.batch_id AND bm.stock_kind = 'good' AND bm.location_id = ? WHERE b.sku_code = s.sku_code) AS batches
         FROM skus s ${SKU_JOIN}
         LEFT JOIN stock_levels l ON l.sku_code = s.sku_code AND l.location_id = ?
         LEFT JOIN stock_movements m ON m.sku_code = s.sku_code AND m.location_id = ?
        GROUP BY s.sku_code, s.product_id, s.size_label, s.packs_per_carton, s.avg_cost, s.bin_location, p.category_key, p.track_batches, t.name, pt.name, l.reorder_level, l.reorder_qty
        ORDER BY s.sku_code`, [Number(cs.low_level_default) || 20, Number(cs.reorder_qty_default) || 0, g.godown_id, g.godown_id, g.godown_id]
    );
    const av = await stock.availability(db, rows.map((r) => r.sku_code), 0, { godown: g.godown_id });
    for (const { avg_cost: ac, ...r } of rows) {
      const a = av.get(r.sku_code);
      out.push({ ...r, ...a, godown_id: g.godown_id, godown: g.name, godown_code: g.code,
        hold: Number(r.hold), damaged: Number(r.damaged), returned: Number(r.returned), rejected: Number(r.rejected), display: Number(r.display),
        reorder_level: Number(r.reorder_level), reorder_qty: Number(r.reorder_qty),
        track_batches: Number(r.track_batches) === 1, batches: Number(r.batches), low: a.available < Number(r.reorder_level),
        ...(cost ? { avg_cost: ac === null ? null : Number(ac), value: ac === null ? null : Math.round(a.good * Number(ac) * 100) / 100 } : {}) });
    }
  }
  return { rows: out, godowns: gs.map((g) => ({ godown_id: g.godown_id, code: g.code, name: g.name })), shelves: stock.KIND_LABEL, seesCost: cost,
    totalValue: cost ? Math.round(out.reduce((x, r) => x + (r.value || 0), 0) * 100) / 100 : null, warnDays: Number(cs.expiry_warn_days) || 60,
    resell: Boolean(cs.returned_resell) };
});

route('put', '/commerce/stock/:sku/levels', 'inventory:edit', async (req) => {
  const level = Number(req.body.reorder_level);
  const qty = Number(req.body.reorder_qty);
  if (!Number.isInteger(level) || level < 0 || level > 100000) throw new InputError('Reorder level: a whole number, 0 or more');
  if (!Number.isInteger(qty) || qty < 0 || qty > 1000000) throw new InputError('Reorder quantity: a whole number, 0 or more (0 = suggest)');
  const [[s]] = await db.query('SELECT sku_code FROM skus WHERE sku_code = ?', [req.params.sku]);
  if (!s) throw new InputError('No SKU', 404);
  const bin = req.body.bin_location === undefined ? undefined : String(req.body.bin_location || '').trim().toUpperCase().slice(0, 30) || null;
  if (bin !== undefined) {
    if (bin && !/^[A-Z0-9 /-]{1,30}$/.test(bin)) throw new InputError('Bin: letters, digits, space, - or /, e.g. R2-S3');
    await db.query('UPDATE skus SET bin_location = ? WHERE sku_code = ?', [bin, s.sku_code]);
  }
  const godown = await godowns.resolve(db, req, req.body.godown_id); // reorder levels are per godown
  const [[before]] = await db.query('SELECT reorder_level, reorder_qty FROM stock_levels WHERE sku_code = ? AND location_id = ?', [s.sku_code, godown]);
  await db.query(`INSERT INTO stock_levels (sku_code, location_id, reorder_level, reorder_qty, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE reorder_level = VALUES(reorder_level), reorder_qty = VALUES(reorder_qty), updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`, [s.sku_code, godown, level, qty, by(req)]);
  await audit(null, { empId: by(req), action: 'update', entity: 'stock_level', entityId: s.sku_code, before: before || null, after: { godown, reorder_level: level, reorder_qty: qty, ...(bin !== undefined ? { bin_location: bin } : {}) } });
  return { sku_code: s.sku_code, godown_id: godown, reorder_level: level, reorder_qty: qty };
});

// Movement log: filters sku, type, from / to (India days), emp, batch (batch no.); newest first, at most 1000.
async function movementRows(req, limit) {
  const [gw, gp] = godowns.where('m.location_id', godowns.viewScope(req));
  const where = [gw];
  const params = [...gp];
  if (req.query.sku) { where.push('m.sku_code = ?'); params.push(String(req.query.sku).toUpperCase()); }
  if (req.query.type) { where.push('m.move_type = ?'); params.push(String(req.query.type)); }
  if (req.query.emp) { where.push('m.emp_id = ?'); params.push(String(req.query.emp)); }
  if (req.query.batch) { where.push('b.batch_no = ?'); params.push(String(req.query.batch).toUpperCase()); }
  for (const [k, op] of [['from', '>='], ['to', '<=']]) {
    if (!req.query[k]) continue;
    if (!pricing.isDate(String(req.query[k]))) throw new InputError(`${k}: a date like 2026-10-01`);
    where.push(`DATE(CONVERT_TZ(m.created_at, '+00:00', '+05:30')) ${op} ?`); params.push(String(req.query[k]));
  }
  const [rows] = await db.query(
    `SELECT m.move_id, m.location_id AS godown_id, g.code AS godown_code, m.sku_code, m.move_type, m.stock_kind, m.delta, m.unit_cost, m.ref_type, m.ref_id, m.note, m.emp_id, m.created_at, b.batch_no,
            TRIM(CONCAT(COALESCE(e.emp_first_name, ''), ' ', COALESCE(e.emp_last_name, ''))) AS emp_name
       FROM stock_movements m JOIN locations g ON g.location_id = m.location_id LEFT JOIN batches b ON b.batch_id = m.batch_id LEFT JOIN staff e ON e.emp_id = m.emp_id
      WHERE ${where.join(' AND ')} ORDER BY m.move_id DESC LIMIT ?`, [...params, limit]
  );
  const cost = seesCost(req);
  return rows.map(({ unit_cost: uc, ...r }) => ({ ...r, delta: Number(r.delta), type_label: stock.MOVE_LABEL[r.move_type] || r.move_type, shelf_label: stock.KIND_LABEL[r.stock_kind] || r.stock_kind,
    ...(cost ? { unit_cost: uc === null ? null : Number(uc) } : {}) }));
}
route('get', '/commerce/movements', 'inventory:view', async (req) => {
  const rows = await movementRows(req, 1000);
  const [gw, gp] = godowns.where('m.location_id', godowns.viewScope(req));
  const [who] = await db.query(`SELECT DISTINCT m.emp_id, TRIM(CONCAT(COALESCE(e.emp_first_name, ''), ' ', COALESCE(e.emp_last_name, ''))) AS name
      FROM stock_movements m LEFT JOIN staff e ON e.emp_id = m.emp_id WHERE ${gw} ORDER BY m.emp_id`, gp);
  return { rows, types: stock.MOVE_LABEL, shelves: stock.KIND_LABEL, godowns: (await stockGodowns(req)).map((g) => ({ godown_id: g.godown_id, code: g.code, name: g.name })), who };
});
route('get', '/commerce/movements/export.xlsx', 'inventory:export', async (req, res) => {
  const rows = await movementRows(req, 20000);
  const cost = seesCost(req);
  const wb = theme.newWorkbook('dFresh Stock movements');
  const filters = ['sku', 'type', 'from', 'to', 'emp', 'batch'].filter((k) => req.query[k]).map((k) => `${k}: ${req.query[k]}`).join(', ') || null;
  theme.tableSheet(wb, 'Movements', {
    title: 'dFresh Stock movements', exportedBy: await exportedBy(req), filters,
    columns: [{ header: 'When', type: 'date' }, { header: 'Godown' }, { header: 'SKU' }, { header: 'Type' }, { header: 'Shelf' }, { header: 'Change', type: 'number' }, { header: 'Batch' },
      ...(cost ? [{ header: 'Cost / pack (Rs)', type: 'number' }] : []), { header: 'Reference' }, { header: 'Note' }, { header: 'Who' }],
    rows: rows.map((r) => [r.created_at, r.godown_code, r.sku_code, r.type_label, r.shelf_label, r.delta, r.batch_no, ...(cost ? [r.unit_cost] : []),
      r.ref_type ? `${r.ref_type} ${r.ref_id}` : null, r.note, `${r.emp_name || ''} (${r.emp_id})`]),
  });
  const bytes = await theme.send(res, wb, `dFresh_Stock_Movements_${theme.istStamp(new Date(), false)}.xlsx`);
  await audit(null, { empId: by(req), action: 'export', entity: 'stock', after: { filters, rows: rows.length, file: 'movements.xlsx', bytes } });
});

// Record form: good -> damaged, or packs back into Returned (R) stock, in one godown. Stock in, write-off and counts have their own tabs.
route('post', '/commerce/movements', 'inventory:create', async (req) => {
  try { return await tx(async (q) => stock.recordMove(q, { ...req.body, godown_id: await godowns.resolve(q, req, req.body.godown_id) }, by(req))); } catch (e) { throw asStock(e); }
});

// Suppliers: Masters > Partners > Suppliers (phase 16, suppliers.js; section buying)

// Stock in
route('get', '/commerce/stock-ins', 'inventory:view', async (req) => {
  const [gw, gp] = godowns.where('i.godown_id', godowns.viewScope(req));
  const [ins] = await db.query(`SELECT i.stock_in_id, i.kind, i.godown_id, g.code AS godown_code, g.name AS godown, i.supplier_id, sp.name AS supplier, DATE_FORMAT(i.received_on, '%Y-%m-%d') AS received_on, i.reference, i.note, i.emp_id, i.created_at,
      TRIM(CONCAT(COALESCE(e.emp_first_name, ''), ' ', COALESCE(e.emp_last_name, ''))) AS emp_name
      FROM stock_ins i JOIN locations g ON g.location_id = i.godown_id LEFT JOIN suppliers sp ON sp.supplier_id = i.supplier_id LEFT JOIN staff e ON e.emp_id = i.emp_id
      WHERE ${gw} ORDER BY i.stock_in_id DESC LIMIT 200`, gp);
  const [lines] = ins.length ? await db.query(`SELECT l.stock_in_id, l.sku_code, l.qty, l.unit_cost, l.avg_before, l.avg_after, b.batch_no, DATE_FORMAT(b.expiry_date, '%Y-%m-%d') AS expiry_date
      FROM stock_in_lines l LEFT JOIN batches b ON b.batch_id = l.batch_id WHERE l.stock_in_id IN (?) ORDER BY l.line_id`, [ins.map((i) => i.stock_in_id)]) : [[]];
  const cost = seesCost(req);
  return { seesCost: cost, rows: ins.map((i) => {
    const ls = lines.filter((l) => l.stock_in_id === i.stock_in_id).map(({ unit_cost: uc, avg_before: ab, avg_after: aa, ...l }) => ({ ...l, ...(cost ? { unit_cost: Number(uc), avg_before: ab === null ? null : Number(ab), avg_after: Number(aa) } : {}) }));
    return { ...i, lines: ls, packs: ls.reduce((a, l) => a + l.qty, 0), ...(cost ? { value: Math.round(ls.reduce((a, l) => a + l.qty * l.unit_cost, 0) * 100) / 100 } : {}) };
  }) };
});
route('post', '/commerce/stock-ins', 'inventory:create', async (req) => {
  // phase 16: bought goods come in through Purchase > Goods in (to QC hold, against a PO); phase 17: made packs come in
  // only through a production run (Production > Production runs). The stock-ins of before stay listed (GET above).
  throw new InputError((req.body || {}).kind === 'purchase' ? 'Bought goods come in through Purchase > Goods in.' : 'Made packs come in through a production run: Production > Production runs.', 410);
});

// Batches: expired / near expiry / ok with their good stock (the godowns in view); the batches of one SKU on one shelf
// of one godown with stock (write-off and recheck pickers: godown_id, else the person's default godown)
route('get', '/commerce/batches', 'inventory:view', async (req) => {
  if (req.query.sku) {
    const kind = stock.KIND_LABEL[req.query.kind] ? req.query.kind : 'good';
    const godown = req.query.godown_id ? Number(req.query.godown_id) : await godowns.defaultFor(db, req);
    godowns.assertSees(req, godown);
    return { rows: (await stock.batchStock(db, String(req.query.sku).toUpperCase(), kind, { godown })).filter((b) => b.qty > 0) };
  }
  return stock.batchList(db, godowns.viewScope(req));
});

// Write-offs (photo optional, kept in the database and shown only here)
route('get', '/commerce/write-offs', 'inventory:view', async (req) => {
  const [gw, gp] = godowns.where('w.godown_id', godowns.viewScope(req));
  const [rows] = await db.query(`SELECT w.write_off_id, w.godown_id, g.code AS godown_code, w.sku_code, w.stock_kind, w.qty, w.reason_type, w.reason, w.value, w.status, w.approval_id, w.emp_id, w.created_at, w.posted_at,
      w.photo IS NOT NULL AS has_photo, b.batch_no, a.status AS approval_status, a.decided_by, a.note AS approval_note
      FROM write_offs w JOIN locations g ON g.location_id = w.godown_id LEFT JOIN batches b ON b.batch_id = w.batch_id LEFT JOIN approvals a ON a.approval_id = w.approval_id
      WHERE ${gw} ORDER BY w.write_off_id DESC LIMIT 200`, gp);
  const cost = seesCost(req);
  const cs = await commerceSettings.read(db);
  return { types: stock.WRITE_OFF_TYPES, kinds: stock.KIND_LABEL, rule: { on: Boolean(cs.approve_writeoff_on), value: Number(cs.approve_writeoff_value_above), qty: Number(cs.approve_writeoff_qty_above) },
    rows: rows.map(({ value, ...r }) => ({ ...r, has_photo: Number(r.has_photo) === 1, ...(cost ? { value: value === null ? null : Number(value) } : {}) })) };
});
route('post', '/commerce/write-offs', 'inventory:create', async (req) => {
  try {
    const r = await tx(async (q) => stock.requestWriteOff(q, { ...req.body, godown_id: await godowns.resolve(q, req, req.body.godown_id) }, by(req), req.file ? { buffer: req.file.buffer, mimetype: req.file.mimetype } : null));
    return seesCost(req) ? r : { ...r, value: undefined };
  } catch (e) { throw asStock(e); }
}, { before: [upload(5)] });
route('get', '/commerce/write-offs/:id/photo', 'inventory:view', async (req, res) => {
  const [[w]] = await db.query('SELECT photo, photo_type FROM write_offs WHERE write_off_id = ?', [Number(req.params.id)]);
  if (!w || !w.photo) throw new InputError('No photo', 404);
  res.set({ 'Content-Type': w.photo_type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline; filename="write-off-photo"' });
  res.send(w.photo);
});

// Stock counts
route('get', '/commerce/counts', 'inventory:view', async (req) => {
  const [gw, gp] = godowns.where('c.godown_id', godowns.viewScope(req));
  const [rows] = await db.query(`SELECT c.count_id, c.godown_id, (SELECT g.code FROM locations g WHERE g.location_id = c.godown_id) AS godown_code, c.scope, c.status, c.approval_id, c.started_by, c.started_at, c.submitted_by, c.submitted_at, c.closed_at,
      COALESCE(ct.name, c.scope) AS scope_label, a.decided_by, a.note AS approval_note,
      (SELECT COUNT(*) FROM stock_count_lines l WHERE l.count_id = c.count_id) AS line_count,
      (SELECT COUNT(*) FROM stock_count_lines l WHERE l.count_id = c.count_id AND l.counted IS NOT NULL) AS counted,
      (SELECT COUNT(*) FROM stock_count_lines l WHERE l.count_id = c.count_id AND l.expected IS NOT NULL AND l.counted <> l.expected) AS differences
      FROM stock_counts c LEFT JOIN category_translations ct ON ct.category_key = c.scope AND ct.lang_code = 'en' LEFT JOIN approvals a ON a.approval_id = c.approval_id
      WHERE ${gw} ORDER BY c.count_id DESC LIMIT 100`, gp);
  const [cats] = await db.query("SELECT c.category_key, COALESCE(t.name, c.category_key) AS label FROM categories c LEFT JOIN category_translations t ON t.category_key = c.category_key AND t.lang_code = 'en' ORDER BY c.sort_order");
  return { rows: rows.map((r) => ({ ...r, scope_label: r.scope === 'all' ? 'All SKUs' : r.scope_label })), categories: cats };
});
route('post', '/commerce/counts', 'inventory:create', async (req) => {
  try { return await tx(async (q) => stock.startCount(q, req.body.scope, by(req), await godowns.resolve(q, req, req.body.godown_id))); } catch (e) { throw asStock(e); }
}, { status: 201 });
route('get', '/commerce/counts/:id', 'inventory:view', async (req) => {
  try { return await stock.countDetail(db, Number(req.params.id)); } catch (e) { throw asStock(e); }
});
route('put', '/commerce/counts/:id', 'inventory:edit', async (req) => {
  try { return await tx((q) => stock.saveCount(q, Number(req.params.id), req.body.lines, by(req))); } catch (e) { throw asStock(e); }
});
route('post', '/commerce/counts/:id/submit', 'inventory:edit', async (req) => {
  try { return await tx((q) => stock.submitCount(q, Number(req.params.id), by(req))); } catch (e) { throw asStock(e); }
});

route('get', '/commerce/reorder', 'inventory:view', async (req) => stock.reorderList(db, (await stockGodowns(req)).map((g) => g.godown_id)));

// Orders (migration 20261021_commerce_07_orders.sql, logic in commerce.js, invoices in invoices.js): entered in the admin;
// prices only here. Section "orders": view = list, order, invoice; create = New order; edit = edit, status, cancel,
// payments, Excel export; approve = may ask to order above the available stock (the request waits for approval).
const commerce = require('./commerce');
const { GST_STATES, stateName, posReason } = require('../shared/gstStates');
const asInput = (e) => (e instanceof commerce.CommerceError || e instanceof invoices.InvoiceError ? new InputError(e.message, e.status) : e);

// The New order / Edit order form: customers (price list, address, credit), SKUs with selling rules, today's own prices
// and the stock (good, reserved by other orders, available), coupons, terms, payment modes, the approval rules.
// ?order=DFO-.. : the stock leaves that order's own reservations out (editing it).
route('get', '/commerce/order-form', 'orders:view', async (req) => {
  if (!canDo(req, 'orders', 'create') && !canDo(req, 'orders', 'edit')) throw new InputError('This needs create or edit on Orders', 403);
  let except = 0;
  if (req.query.order) { const [[o]] = await db.query('SELECT order_id FROM orders WHERE order_no = ?', [String(req.query.order)]); except = o ? o.order_id : 0; }
  const ownEmp = await ownOnly(req);
  const gScope = godowns.viewScope(req); // the customers of the godowns in view (an order is made in its customer's godown)
  const [custRows] = await db.query(
    `SELECT c.customer_id, c.customer_no, c.name, c.business_name, c.phone, ct.label AS ctype, c.type_key, c.godown_id, c.status, c.hold_reason, c.credit_days, c.credit_limit,
            COALESCE(c.price_list, ct.list_key, (SELECT pl.list_key FROM price_lists pl WHERE pl.is_default = 1 LIMIT 1)) AS list_key, c.price_list IS NOT NULL AS own_list,
            (SELECT a.town FROM customer_addresses a WHERE a.customer_id = c.customer_id AND a.kind = 'shipping' AND a.is_default = 1 AND a.is_active = 1 LIMIT 1) AS town,
            (SELECT COALESCE(SUM(w.amount), 0) FROM wallet_entries w WHERE w.customer_id = c.customer_id) AS wallet,
            (SELECT COALESCE(SUM(o.amount_due), 0) FROM orders o WHERE o.customer_id = c.customer_id AND o.status <> 'cancelled' AND o.amount_due > 0) AS outstanding,
            (SELECT COUNT(*) FROM invoices i JOIN orders o ON o.order_id = i.order_id WHERE o.customer_id = c.customer_id AND ${commerce.OVERDUE_SQL}) AS overdue
       FROM customers c JOIN customer_types ct ON ct.type_key = c.type_key WHERE c.merged_into IS NULL AND (c.status <> 'blocked' OR c.customer_id = ?) ${ownEmp ? 'AND c.owner_emp_id = ?' : ''}
        AND ${inScope('c.godown_id', gScope)} ORDER BY c.name`,
    [except ? (await db.query('SELECT customer_id FROM orders WHERE order_id = ?', [except]))[0][0].customer_id : 0, ...(ownEmp ? [ownEmp] : [])]
  );
  const [addrRows] = custRows.length ? await db.query(`SELECT address_id, customer_id, kind, label, name, gstin, contact_person, phone, address, town, state_code, pincode, delivery_area_id, is_default
      FROM customer_addresses WHERE is_active = 1 AND customer_id IN (?) ORDER BY is_default DESC, address_id`, [custRows.map((c) => c.customer_id)]) : [[]];
  const [contactRows] = custRows.length ? await db.query('SELECT contact_id, customer_id, name, role, phone, email FROM customer_contacts WHERE is_active = 1 AND customer_id IN (?) ORDER BY contact_id', [custRows.map((c) => c.customer_id)]) : [[]];
  const customers = custRows.map((c) => ({ ...c, own_list: Number(c.own_list) === 1, addresses: addrRows.filter((a) => a.customer_id === c.customer_id).map((a) => ({ ...a, is_default: Number(a.is_default) === 1 })),
    contacts: contactRows.filter((x) => x.customer_id === c.customer_id) }));
  const today = pricing.istToday();
  const own = await pricing.ownPricesOn(db, today);
  const all = (await pricing.skuRows(db)).filter((s) => s.is_active);
  // the stock of each customer's godown (the form shows the chosen customer's): { godown_id: { sku: { good, reserved, available... } } }
  const stockByGodown = {};
  for (const g of [...new Set(custRows.map((c) => Number(c.godown_id)))]) {
    stockByGodown[g] = Object.fromEntries(await commerce.availability(db, all.map((s) => s.sku_code), except, { godown: g }));
  }
  const skus = all.map((s) => ({ sku_code: s.sku_code, name: s.name, size_label: s.size_label, gst_rate: s.gst_rate, packs_per_carton: s.packs_per_carton,
    min_order_qty: s.min_order_qty, sell_unit: s.sell_unit, own: own.get(s.sku_code) || {}, min_price: s.min_price }));
  const [coupons] = await db.query(`SELECT code, description, kind, value, min_order, max_discount FROM coupons WHERE is_active = 1
      AND (valid_from IS NULL OR valid_from <= ?) AND (valid_to IS NULL OR valid_to >= ?) ORDER BY code`, [pricing.istToday(), pricing.istToday()]);
  const cs = await commerceSettings.read(db);
  return {
    customers: customers.map((c) => ({ ...c, wallet: Number(c.wallet), outstanding: Number(c.outstanding), overdue: Number(c.overdue), credit_limit: Number(c.credit_limit) })),
    skus, stockByGodown, coupons, terms: cs.credit_sales === false ? { cod: commerce.TERMS.cod, advance: commerce.TERMS.advance } : commerce.TERMS, lists: await pricing.lists(db), basis: await pricing.basis(db), today, states: GST_STATES,
    kits: (await db.query("SELECT k.kit_key, k.kit_code, COALESCE(t.name, k.kit_key) AS name FROM kits k LEFT JOIN kit_translations t ON t.kit_key = k.kit_key AND t.lang_code = 'en' WHERE k.status = 'active' ORDER BY k.sort_order"))[0],
    sellerState: cs.invoice_seller_state_code, posRule: cs.place_of_supply_rule, roundOff: Boolean(cs.invoice_round_off), canOverride: canDo(req, 'orders', 'approve'),
    methods: (await db.query('SELECT method_id, label, kind FROM delivery_methods WHERE is_active = 1 ORDER BY sort_order, method_id'))[0],
    areas: (await db.query('SELECT area_id, label, towns, charge, free_above FROM delivery_areas WHERE is_active = 1 ORDER BY sort_order, area_id'))[0]
      .map((a) => ({ ...a, charge: Number(a.charge), free_above: a.free_above === null ? null : Number(a.free_above) })),
    deliveryGstRate: Number(cs.delivery_charge_gst_rate) || 0,
    // phase 15 (D7): a typed price below the pack's lowest allowed price waits (price_floor); the list form shows it
    approval: { floor: (await approvals.rules(db)).some((r) => r.kind === 'price_floor' && r.is_on), credit: cs.approve_credit_order !== false, stock: cs.approve_over_available !== false },
    manualDiscount: Boolean(cs.manual_discount_allowed), walletOn: cs.wallet_enabled !== false, walletMaxPct: Number(cs.wallet_max_use_pct), walletGst: cs.cashback_gst_treatment === 'payment' ? 'payment' : 'discount',
    discountLimit: cs.approve_discount_on ? Number(cs.approve_discount_pct_above) : null,
  };
});

// What the order would be as it is typed (totals, offers on the lines, free lines, coupon, wallet, approvals); nothing saved
route('post', '/commerce/orders/preview', 'orders:view', async (req) => {
  if (!canDo(req, 'orders', 'create') && !canDo(req, 'orders', 'edit')) throw new InputError('This needs create or edit on Orders', 403);
  const b0 = req.body || {};
  // the customer the preview is computed for: the order's when editing (its customer cannot change), else the chosen one
  const [[po]] = b0.order_no ? await db.query('SELECT customer_id FROM orders WHERE order_no = ?', [String(b0.order_no)]) : [[null]];
  if (b0.order_no && !po) throw new InputError('Order not found', 404);
  await seeCustomer(req, po ? po.customer_id : b0.customer_id);
  try {
    return await commerce.previewOrder(db, req.body || {}, by(req), { orderNo: req.body && req.body.order_no ? String(req.body.order_no) : null, canOverride: canDo(req, 'orders', 'approve'), admin: req.admin });
  } catch (e) { throw asInput(e); }
});

// List filters: status, pay (payment status), overdue=1, from / to (order day, India), type (customer type key),
// q (DFO number, invoice number, customer name or phone).
async function orderRows(req, limit = 500) {
  const [gw, gp] = godowns.where('o.godown_id', godowns.viewScope(req));
  const where = [gw];
  const params = [...gp];
  const ownEmp = await ownOnly(req); // own customers only (Commerce setting): their orders only
  if (ownEmp) { where.push('c.owner_emp_id = ?'); params.push(ownEmp); }
  const st = String(req.query.status || '');
  if (commerce.STATUS_LABEL[st]) { where.push('o.status = ?'); params.push(st); }
  if (st === 'out') where.push("o.status IN ('out_for_delivery', 'with_courier')"); // the list's "Out for delivery / With courier" chip
  if (st === 'packs') where.push("o.status IN ('packing', 'packed')"); // phase 19 (v23 tabs): Packing and packed
  if (st === 'dispatched') where.push("o.status IN ('out_for_delivery', 'with_courier', 'failed')"); // Dispatched
  if (commerce.PAYMENT_STATUS[req.query.pay]) { where.push('o.payment_status = ?'); params.push(req.query.pay); }
  if (req.query.overdue === '1') where.push(`i.invoice_id IS NOT NULL AND ${commerce.OVERDUE_SQL}`);
  for (const [k, op] of [['from', '>='], ['to', '<=']]) {
    if (!req.query[k]) continue;
    if (!pricing.isDate(String(req.query[k]))) throw new InputError(`${k}: a date like 2026-10-01`);
    where.push(`DATE(CONVERT_TZ(o.created_at, '+00:00', '+05:30')) ${op} ?`); params.push(String(req.query[k]));
  }
  if (req.query.type) { where.push('COALESCE(ct.type_key, \'default\') = ?'); params.push(String(req.query.type)); }
  const term = String(req.query.q || '').trim().slice(0, 60);
  if (term) {
    const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const digits = term.replace(/\D/g, '');
    where.push(`(o.order_no LIKE ? OR i.invoice_no LIKE ? OR c.name LIKE ? OR c.business_name LIKE ?${digits.length >= 4 ? " OR REGEXP_REPLACE(c.phone, '[^0-9]', '') LIKE ?" : ''})`);
    params.push(like, like, like, like, ...(digits.length >= 4 ? [`%${digits}%`] : []));
  }
  const [rows] = await db.query(
    `SELECT o.order_no, o.godown_id, (SELECT g.code FROM locations g WHERE g.location_id = o.godown_id) AS godown_code, o.status, o.payment_status, o.payment_terms, o.gst_type, o.place_of_supply, o.coupon_code, o.total, o.amount_due, o.created_at,
            o.dispatched_at, o.delivered_at, c.name AS customer, c.phone, ct.label AS ctype, c.type_key, o.ship_town AS town,
            i.invoice_no, DATE_FORMAT(i.due_on, '%Y-%m-%d') AS due_on,
            (i.invoice_id IS NOT NULL AND ${commerce.OVERDUE_SQL}) AS overdue,
            (SELECT SUM(qty) FROM order_items it WHERE it.order_id = o.order_id) AS units,
            (SELECT COALESCE(SUM(qty), 0) FROM stock_reservations r WHERE r.order_id = o.order_id AND r.status = 'active') AS held,
            (SELECT COALESCE(SUM(back_qty), 0) FROM order_items it WHERE it.order_id = o.order_id) AS back, o.hold_until, o.hold_gone, o.rev, o.delivery_kind,
            (SELECT it.sku_code FROM order_items it WHERE it.order_id = o.order_id ORDER BY it.line_id LIMIT 1) AS first_sku, (SELECT COUNT(*) FROM order_items it WHERE it.order_id = o.order_id) AS n_lines
       FROM orders o JOIN customers c ON c.customer_id = o.customer_id
       JOIN customer_types ct ON ct.type_key = c.type_key
       LEFT JOIN invoices i ON i.live_order_id = o.order_id
      WHERE ${where.join(' AND ')} ORDER BY o.order_id DESC LIMIT ?`, [...params, limit]
  );
  const [nm] = rows.length ? await db.query(`SELECT s.sku_code, ${SKU_NAME} AS name FROM skus s ${SKU_JOIN} WHERE s.sku_code IN (?)`, [[...new Set(rows.map((r) => r.first_sku).filter(Boolean)), '']]) : [[]];
  const names = Object.fromEntries(nm.map((x) => [x.sku_code, x.name]));
  const now = Date.now();
  return rows.map((r) => ({ ...r, total: Number(r.total), amount_due: Number(r.amount_due), overdue: Number(r.overdue) === 1, units: Number(r.units), held: Number(r.held), back: Number(r.back),
    hold_gone: Number(r.hold_gone) === 1, hours_left: r.hold_until && r.status === 'new' ? Math.round((new Date(r.hold_until).getTime() - now) / 36e5) : null, first_name: names[r.first_sku] || r.first_sku, n_lines: Number(r.n_lines) }));
}

route('get', '/commerce/orders', 'orders:view', async (req) => {
  await tx((q) => commerce.sweepHolds(q)); // held stock past the hold time goes back first (phase 19)
  const rows = await orderRows(req);
  const own = await ownOnly(req);
  const mine = `${own ? ' AND o.customer_id IN (SELECT customer_id FROM customers WHERE owner_emp_id = ?)' : ''} AND ${inScope('o.godown_id', godowns.viewScope(req))}`;
  const [counts] = await db.query(`SELECT o.status, COUNT(*) AS n FROM orders o WHERE 1 = 1${mine} GROUP BY o.status`, own ? [own] : []);
  const [[od]] = await db.query(`SELECT COUNT(*) AS n FROM orders o JOIN invoices i ON i.live_order_id = o.order_id WHERE ${commerce.OVERDUE_SQL}${mine}`, own ? [own] : []);
  const [[hg]] = await db.query(`SELECT COUNT(*) AS n FROM orders o WHERE o.status = 'new' AND o.hold_gone = 1${mine}`, own ? [own] : []);
  return { rows, counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])), overdue: Number(od.n), labels: commerce.STATUS_LABEL, payLabels: commerce.PAYMENT_STATUS, lists: await pricing.lists(db),
    hold_hours: (await commerce.orderSwitches(db)).hours, hold_gone: Number(hg.n) };
});

route('get', '/commerce/orders/export.xlsx', 'orders:export', async (req, res) => {
  const rows = await orderRows(req, 5000);
  const wb = theme.newWorkbook('dFresh Orders');
  const filters = ['status', 'pay', 'overdue', 'from', 'to', 'type', 'q'].filter((k) => req.query[k]).map((k) => `${k}: ${req.query[k]}`).join(', ') || null;
  theme.tableSheet(wb, 'Orders', {
    title: 'dFresh Orders', exportedBy: await exportedBy(req), filters,
    columns: [{ header: 'Order' }, { header: 'Date', type: 'date' }, { header: 'Customer' }, { header: 'Phone' }, { header: 'Type' }, { header: 'Status' },
      { header: 'Units', type: 'number' }, { header: 'Total (Rs)', type: 'number' }, { header: 'Payment' }, { header: 'Due (Rs)', type: 'number' },
      { header: 'Invoice' }, { header: 'Due on' }, { header: 'Overdue' }, { header: 'GST' }, { header: 'Ship to' }],
    rows: rows.map((r) => [r.order_no, r.created_at, r.customer, r.phone, r.ctype, commerce.STATUS_LABEL[r.status], r.units, r.total, commerce.PAYMENT_STATUS[r.payment_status],
      r.amount_due, r.invoice_no, r.due_on, r.overdue ? 'Yes' : '', r.gst_type === 'intra' ? 'CGST + SGST' : 'IGST', `${r.town || ''} (${stateName(r.place_of_supply)})`]),
  });
  const bytes = await theme.send(res, wb, `dFresh_Orders_${theme.istStamp(new Date(), false)}.xlsx`);
  await audit(null, { empId: by(req), action: 'export', entity: 'order', after: { filters, rows: rows.length, file: 'orders.xlsx', bytes } });
});

route('get', '/commerce/orders/:no', 'orders:view', async (req) => {
  const [[o]] = await db.query(
    `SELECT o.*, c.customer_no, c.name AS customer, c.phone, c.email, ct.label AS ctype, c.status AS customer_status, c.owner_emp_id, c.credit_days AS customer_credit_days, c.credit_limit
       FROM orders o JOIN customers c ON c.customer_id = o.customer_id JOIN customer_types ct ON ct.type_key = c.type_key WHERE o.order_no = ?`, [req.params.no]
  );
  if (!o) throw new InputError('Order not found', 404);
  const ownO = await ownOnly(req);
  if (ownO && o.owner_emp_id !== ownO) throw new InputError('This order is for a customer of another sales owner', 403);
  const [items] = await db.query(`SELECT i.sku_code, i.is_free, i.kit_key, i.kit_qty, i.free_why, i.back_qty, i.dropped_qty, i.qty, i.price, i.list_price, i.offer_id, i.offer_discount, i.coupon_discount, i.wallet_discount, i.hsn, i.gst_rate, i.taxable, i.cgst, i.sgst, i.igst,
       i.line_total, ${SKU_NAME} AS name, s.size_label, s.packs_per_carton, s.min_order_qty, s.sell_unit, f.name AS offer_name, f.kind AS offer_kind, f.pct AS offer_pct, f.min_qty AS offer_min_qty,
       f.min_unit AS offer_min_unit, f.buy_qty AS offer_buy, f.get_qty AS offer_get, f.get_sku_code AS offer_get_sku
       FROM order_items i JOIN skus s ON s.sku_code = i.sku_code ${SKU_JOIN} LEFT JOIN offers f ON f.offer_id = i.offer_id WHERE i.order_id = ? ORDER BY i.sku_code, i.is_free`, [o.order_id]);
  const [walletRows] = await db.query("SELECT entry_id, source, amount, reason, created_at FROM wallet_entries WHERE order_id = ? ORDER BY entry_id", [o.order_id]);
  const [hist] = await db.query('SELECT from_status, to_status, note, emp_id, created_at FROM order_status_history WHERE order_id = ? ORDER BY id', [o.order_id]);
  const [pays] = await db.query("SELECT payment_id, kind, mode, amount, DATE_FORMAT(received_on, '%Y-%m-%d') AS received_on, reference, note, emp_id, created_at, reversed_at, (SELECT r.receipt_no FROM receipts r WHERE r.receipt_id = payments.receipt_id) AS receipt_no FROM payments WHERE order_id = ? ORDER BY payment_id", [o.order_id]);
  const [invs] = await db.query(`SELECT i.invoice_id, i.invoice_no, i.status, i.issued_at, DATE_FORMAT(i.due_on, '%Y-%m-%d') AS due_on, i.total, i.is_demo, i.cancelled_at, i.cancel_reason
       FROM invoices i WHERE i.order_id = ? ORDER BY i.invoice_id`, [o.order_id]);
  const [cnotes] = await db.query(`SELECT cn.credit_note_id, cn.credit_note_no, cn.invoice_id, cn.total, cn.issued_at, cn.reason, r.return_no
       FROM credit_notes cn JOIN invoices i ON i.invoice_id = cn.invoice_id LEFT JOIN returns r ON r.return_id = cn.return_id WHERE i.order_id = ? ORDER BY cn.credit_note_id`, [o.order_id]);
  const [appr] = await db.query("SELECT approval_id, kind, status, summary, requested_by, decided_by, note FROM approvals WHERE ref_type = 'order' AND ref_id = ? ORDER BY approval_id", [o.order_no]);
  const [res] = await db.query("SELECT sku_code, qty, status FROM stock_reservations WHERE order_id = ? AND status = 'active'", [o.order_id]);
  const batchesOut = await stock.batchesOfOrder(db, o.order_no);
  const [[dl]] = await db.query(`SELECT dm.label AS method, a.label AS area, cr.name AS courier, cr.tracking_url FROM orders o LEFT JOIN delivery_methods dm ON dm.method_id = o.delivery_method_id
      LEFT JOIN delivery_areas a ON a.area_id = o.delivery_area_id LEFT JOIN couriers cr ON cr.courier_id = o.courier_id WHERE o.order_id = ?`, [o.order_id]);
  const [trips] = await db.query(`SELECT s.stop_id, s.trip_id, s.kind, s.status, s.receiver_name, s.failed_reason, s.cash_collected, s.photo IS NOT NULL AS has_photo, s.done_at, t.status AS trip_status, d.name AS driver, v.number AS vehicle
      FROM trip_stops s JOIN delivery_trips t ON t.trip_id = s.trip_id JOIN drivers d ON d.driver_id = t.driver_id JOIN vehicles v ON v.vehicle_id = t.vehicle_id WHERE s.order_id = ? ORDER BY s.stop_id`, [o.order_id]);
  const listLabel = (await pricing.lists(db)).find((l) => l.key === o.price_list);
  const cs = await commerceSettings.read(db);
  const live = invs.find((i) => i.status === 'issued');
  const msgs = await notificationRows('n.order_id = ?', [o.order_id], 100);
  const [[contact]] = o.contact_id ? await db.query('SELECT name, email FROM customer_contacts WHERE contact_id = ?', [o.contact_id]) : [[null]];
  const overdue = Boolean(live && o.status !== 'cancelled' && Number(o.amount_due) > 0.005 && live.due_on < pricing.istToday() && (o.payment_terms !== 'cod' || o.status === 'delivered'));
  // phase 19: revisions, the quote or standing order it came from, the kits on it, who approved it, the hold time
  const [revs] = await db.query('SELECT rev, total, `lines`, saved_at, emp_id FROM order_revisions WHERE order_id = ? ORDER BY rev DESC', [o.order_id]);
  const [[fromQ]] = o.quote_id ? await db.query("SELECT quote_no, DATE_FORMAT(valid_until, '%Y-%m-%d') AS valid_until FROM quotes WHERE quote_id = ?", [o.quote_id]) : [[null]];
  const [kitNames] = await db.query("SELECT k.kit_key, k.kit_code, COALESCE(t.name, k.kit_key) AS name FROM kits k LEFT JOIN kit_translations t ON t.kit_key = k.kit_key AND t.lang_code = 'en'");
  const okBy = o.ok_by ? { name: await empName(db, o.ok_by) } : null;
  const heldBy = Object.fromEntries(res.map((x) => [x.sku_code, Number(x.qty)]));
  return {
    ...o, history: hist, payments: pays, batches: batchesOut,
    revisions: revs.map((x) => ({ ...x, total: Number(x.total), lines: typeof x.lines === 'string' ? JSON.parse(x.lines) : x.lines })), quote: fromQ || null,
    standing_no: o.standing_id ? `STO-${String(o.standing_id).padStart(4, '0')}` : null, ok_by_name: okBy ? okBy.name : null, held_by_sku: heldBy,
    held_total: res.reduce((a, x) => a + Number(x.qty), 0), back_total: items.reduce((a, i) => a + Number(i.back_qty), 0), hold_gone: Number(o.hold_gone) === 1,
    hours_left: o.hold_until && o.status === 'new' ? Math.round((new Date(o.hold_until).getTime() - Date.now()) / 36e5) : null,
    kits: Object.fromEntries(kitNames.map((k) => [k.kit_key, { code: k.kit_code, name: k.name }])),
    invoices: invs.map((i) => ({ ...i, is_demo: Number(i.is_demo) === 1, credit_notes: cnotes.filter((c) => c.invoice_id === i.invoice_id).map((c) => ({ ...c, total: Number(c.total) })) })),
    approvals: appr.map((a) => ({ ...a, kind_label: (approvals.KINDS[a.kind] || {}).label || a.kind })), reserved: res,
    status_label: commerce.STATUS_LABEL[o.status], pay_label: commerce.PAYMENT_STATUS[o.payment_status], terms_label: commerce.TERMS[o.payment_terms],
    editable: commerce.EDITABLE[o.status] || null, overdue, due_on: live ? live.due_on : null,
    gst_label: `${o.gst_type === 'intra' ? 'CGST + SGST' : 'IGST'} - place of supply ${stateName(o.place_of_supply)} (${o.place_of_supply}): ${posReason(o.bill_gstin, o.place_of_supply)}${o.gst_type === 'intra' ? ', the seller\'s state' : ', another state than the seller\'s'}`,
    bill_state: stateName(o.bill_state_code), ship_state: stateName(o.ship_state_code),
    price_list_label: listLabel ? listLabel.label : o.price_list, prices_basis: pricing.basisOf(listLabel ? listLabel.typed : 'ex').short,
    modes: commerce.modesOffered(cs), modeLabels: commerce.MODES, cancelNeedsApproval: commerce.GONE.includes(o.status) && Boolean(cs.approve_cancel_after_dispatch),
    delivery_method: dl.method, delivery_area: dl.area, courier: dl.courier, tracking_link: dl.tracking_url && o.awb_no ? dl.tracking_url.replace('{awb}', encodeURIComponent(o.awb_no)) : null,
    trips: trips.map((x) => ({ ...x, has_photo: Number(x.has_photo) === 1, cash_collected: Number(x.cash_collected) })), gone: Boolean(o.dispatched_at),
    items: items.map((i) => ({ ...i, is_free: Number(i.is_free) === 1, offer_label: i.offer_id ? `${i.offer_name}: ${i.offer_kind === 'slab' ? promotions.slabText({ pct: i.offer_pct, min_qty: i.offer_min_qty, min_unit: i.offer_min_unit })
      : promotions.bxgyText({ buy_qty: i.offer_buy, get_qty: i.offer_get, get_sku_code: i.offer_get_sku })}` : null })),
    walletEntries: walletRows.map((w) => ({ ...w, amount: Number(w.amount) })), notifications: msgs, contact: contact || null,
    cashback: { amount: o.cashback_amount === null ? null : Number(o.cashback_amount), at: o.cashback_at, mode: cs.cashback_credit_at,
      due_on: o.delivered_at && o.cashback_amount === null ? new Date(new Date(o.delivered_at).getTime() + 5.5 * 3600e3 + (cs.cashback_credit_at === 'delivery' ? 0 : (Number(cs.return_window_days) + 1)) * 86400e3).toISOString().slice(0, 10) : null },
  };
});

route('post', '/commerce/orders', 'orders:create', async (req) => {
  await seeCustomer(req, (req.body || {}).customer_id);
  try {
    return await tx((q) => commerce.createOrder(q, req.body, by(req), { canOverride: canDo(req, 'orders', 'approve'), admin: req.admin }));
  } catch (e) { throw asInput(e); }
});

route('put', '/commerce/orders/:no', 'orders:edit', async (req) => {
  const [[ord]] = await db.query('SELECT customer_id FROM orders WHERE order_no = ?', [req.params.no]);
  if (ord) await seeCustomer(req, ord.customer_id);
  try {
    return await tx((q) => commerce.updateOrder(q, req.params.no, req.body, by(req), { canOverride: canDo(req, 'orders', 'approve'), admin: req.admin }));
  } catch (e) { throw asInput(e); }
});

route('post', '/commerce/orders/:no/cancel', 'orders:cancel', async (req) => {
  try {
    return await tx((q) => commerce.cancelOrder(q, req.params.no, req.body.reason, by(req)));
  } catch (e) { throw asInput(e); }
});

route('post', '/commerce/orders/:no/payments', 'orders:edit', async (req) => {
  try {
    return await tx((q) => commerce.recordPayment(q, req.params.no, req.body || {}, by(req), { canApprove: canDo(req, 'orders', 'approve') }));
  } catch (e) { throw asInput(e); }
});

// ---------------------------------------------------------------------------------------------
// Packing and delivery (docs/COMMERCE-SPEC.md 5.3, 5.4; logic in delivery.js). Section "packing": view = queues, pick
// list, pack check, slips; edit = start packing, scan, mark packed; approve = pack without a full scan (with a reason).
// Section "delivery": create = plan trips, the Delivery screen (all trips); edit = start / mark stops / cash / end
// trips, courier hand-over, pickup, re-attempt, return to the godown; view = My trips. A driver (delivery edit without
// create) acts only on trips whose driver is linked to them (Commerce settings > Drivers).
// ---------------------------------------------------------------------------------------------
const delivery = require('./delivery');
const asDelivery = (e) => {
  if (!(e instanceof delivery.DeliveryError || e instanceof commerce.CommerceError)) return e;
  const x = new InputError(e.message, e.status);
  if (e.fields) { x.code = 'fields'; x.fields = e.fields; } // phase 20: the field to mark red
  return x;
};
const office = (req) => canDo(req, 'delivery', 'create');
const ORDER_LIST = `SELECT o.order_no, o.godown_id, (SELECT g.code FROM locations g WHERE g.location_id = o.godown_id) AS godown_code, o.status, o.delivery_kind, o.payment_terms, o.amount_due, o.total, o.cartons, o.weight_kg, o.created_at, o.packed_at, o.packing_at,
       o.ship_name, o.ship_address, o.ship_town, o.ship_pincode, o.ship_phone, o.delivery_area_id, o.awb_no, o.courier_id, o.failed_reason, o.failed_at, o.courier_at,
       c.name AS customer, a.label AS area, dm.label AS method, cr.name AS courier, cr.tracking_url,
       (SELECT SUM(qty) FROM order_items i WHERE i.order_id = o.order_id) AS units
  FROM orders o JOIN customers c ON c.customer_id = o.customer_id
  LEFT JOIN delivery_areas a ON a.area_id = o.delivery_area_id LEFT JOIN delivery_methods dm ON dm.method_id = o.delivery_method_id
  LEFT JOIN couriers cr ON cr.courier_id = o.courier_id`;
const trackLink = (r) => (r.tracking_url && r.awb_no ? r.tracking_url.replace('{awb}', encodeURIComponent(r.awb_no)) : null);
const orderOut = (r) => ({ ...r, amount_due: Number(r.amount_due), total: Number(r.total), units: Number(r.units), tracking_link: trackLink(r) });
/** 404 unless every one of these orders is in a godown this request may see (pick lists, start packing) */
async function seeOrders(req, nos) {
  if (!nos.length) return;
  const [rows] = await db.query('SELECT order_no, godown_id FROM orders WHERE order_no IN (?)', [nos]);
  for (const r of rows) godowns.assertSees(req, r.godown_id, `Order ${r.order_no} not found`);
}

route('get', '/commerce/packing', 'packing:view', async (req) => {
  const [rows] = await db.query(`${ORDER_LIST}
      WHERE (o.status IN ('new', 'packing') OR (o.status = 'packed' AND o.packed_at > UTC_TIMESTAMP() - INTERVAL 3 DAY)) AND ${inScope('o.godown_id', godowns.viewScope(req))} ORDER BY o.order_id`);
  const [held] = await db.query("SELECT DISTINCT ref_id FROM approvals WHERE ref_type = 'order' AND status = 'pending' AND kind IN ('price_below_list', 'over_available', 'credit_order')");
  const waiting = new Set(held.map((h) => h.ref_id));
  return { rows: rows.map((r) => ({ ...orderOut(r), waiting: waiting.has(r.order_no) })) };
});
route('post', '/commerce/packing/picklist', 'packing:view', async (req) => {
  await seeOrders(req, (req.body.order_nos || []).map(String));
  try { return await delivery.pickList(db, (req.body.order_nos || []).map(String)); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/packing/start', 'packing:edit', async (req) => {
  await seeOrders(req, (req.body.order_nos || []).map(String));
  try { return await tx((q) => delivery.startPacking(q, (req.body.order_nos || []).map(String), by(req))); } catch (e) { throw asDelivery(e); }
});
route('get', '/commerce/packing/:no', 'packing:view', async (req) => {
  const [[o]] = await db.query(`${ORDER_LIST} WHERE o.order_no = ?`, [req.params.no]);
  if (!o) throw new InputError('Order not found', 404);
  const [[id]] = await db.query('SELECT order_id FROM orders WHERE order_no = ?', [req.params.no]);
  const [scans] = await db.query('SELECT scan_id, code, qty, result, message, emp_id, created_at FROM pack_scans WHERE order_id = ? ORDER BY scan_id DESC LIMIT 40', [id.order_id]);
  return { order: orderOut(o), ...(await delivery.packState(db, id.order_id)), scans, canOverride: canDo(req, 'packing', 'approve') };
});
route('post', '/commerce/packing/:no/scan', 'packing:edit', async (req) => {
  try { return await tx((q) => delivery.packScan(q, req.params.no, req.body.code, by(req), { n: req.body.n, batch: req.body.batch })); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/packing/:no/undo', 'packing:edit', async (req) => { // phase 20: one scan off
  try { return await tx((q) => delivery.undoScan(q, req.params.no, (req.body || {}).scan_id, by(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/packing/:no/reset', 'packing:edit', async (req) => {
  try { return await tx((q) => delivery.resetScans(q, req.params.no, by(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/packing/:no/packed', 'packing:edit', async (req) => {
  try { return await tx((q) => delivery.markPacked(q, req.params.no, req.body || {}, by(req), canDo(req, 'packing', 'approve'))); } catch (e) { throw asDelivery(e); }
});
// packing slip and carton labels: the order, its addresses, lines (with the picked batches), cartons
route('get', '/commerce/packing/:no/slip', 'packing:view', async (req) => {
  const [[o]] = await db.query(`SELECT o.order_id, o.order_no, o.status, o.cartons, o.weight_kg, o.delivery_kind, o.payment_terms, o.amount_due, o.note, o.awb_no, o.created_at,
      o.ship_name, o.ship_address, o.ship_town, o.ship_state_code, o.ship_pincode, o.ship_phone, c.name AS customer, dm.label AS method, cr.name AS courier
      FROM orders o JOIN customers c ON c.customer_id = o.customer_id LEFT JOIN delivery_methods dm ON dm.method_id = o.delivery_method_id LEFT JOIN couriers cr ON cr.courier_id = o.courier_id
      WHERE o.order_no = ?`, [req.params.no]);
  if (!o) throw new InputError('Order not found', 404);
  const st = await delivery.packState(db, o.order_id);
  const [site] = await db.query("SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN ('office_phone')");
  return { ...o, amount_due: Number(o.amount_due), ship_state: stateName(o.ship_state_code), lines: st.lines, phone: (site[0] || {}).setting_value || '' };
});

// the Delivery screen (office): packed orders by kind, failed ones, couriers on the way, trips, setup lists
route('get', '/commerce/delivery', 'delivery:create', async (req) => {
  const gScope = godowns.viewScope(req);
  const [rows] = await db.query(`${ORDER_LIST} WHERE o.status IN ('packed', 'failed', 'with_courier') AND ${inScope('o.godown_id', gScope)} ORDER BY o.order_id`);
  const [onTrip] = await db.query("SELECT s.order_id, o.order_no, t.trip_id FROM trip_stops s JOIN delivery_trips t ON t.trip_id = s.trip_id JOIN orders o ON o.order_id = s.order_id WHERE t.status = 'planned' AND s.kind = 'delivery'");
  const [pickups] = await db.query(`SELECT r.return_no, r.godown_id, r.status, o.order_no, c.name AS customer, o.ship_name, o.ship_address, o.ship_town, o.ship_pincode, o.ship_phone, o.delivery_area_id, a.label AS area, r.created_at,
      (SELECT GROUP_CONCAT(CONCAT(x.qty, ' x ', x.sku_code) ORDER BY x.line_id SEPARATOR ', ') FROM return_items x WHERE x.return_id = r.return_id) AS items,
      (SELECT t.trip_id FROM trip_stops s JOIN delivery_trips t ON t.trip_id = s.trip_id WHERE s.return_id = r.return_id AND s.status = 'pending' AND t.status IN ('planned', 'out') LIMIT 1) AS trip_id
      FROM returns r JOIN orders o ON o.order_id = r.order_id JOIN customers c ON c.customer_id = o.customer_id LEFT JOIN delivery_areas a ON a.area_id = o.delivery_area_id
      WHERE r.collection = 'trip' AND r.status IN ('requested', 'collecting') AND r.picked_up_at IS NULL AND ${inScope('r.godown_id', gScope)}
        AND NOT EXISTS (SELECT 1 FROM approvals ap WHERE ap.ref_type = 'return' AND ap.ref_id = r.return_no AND ap.kind = 'return_window' AND ap.status = 'pending')
      ORDER BY r.return_id`);
  const planned = new Map(onTrip.map((x) => [x.order_no, x.trip_id]));
  const [trips] = await db.query(`SELECT t.trip_id, t.godown_id, (SELECT g.code FROM locations g WHERE g.location_id = t.godown_id) AS godown_code, DATE_FORMAT(t.trip_date, '%Y-%m-%d') AS trip_date, t.status, t.cash_expected, t.cash_collected, t.cash_handed, t.started_at, t.ended_at,
      v.number AS vehicle, d.name AS driver, a.label AS area,
      (SELECT COUNT(*) FROM trip_stops s WHERE s.trip_id = t.trip_id) AS stops, (SELECT SUM(s.status IN ('delivered', 'picked_up')) FROM trip_stops s WHERE s.trip_id = t.trip_id) AS delivered,
      (SELECT SUM(s.status = 'failed') FROM trip_stops s WHERE s.trip_id = t.trip_id) AS failed,
      (SELECT SUM(s.status <> 'pending') FROM trip_stops s WHERE s.trip_id = t.trip_id) AS done,
      (SELECT COALESCE(SUM(o.weight_kg), 0) FROM trip_stops s JOIN orders o ON o.order_id = s.order_id WHERE s.trip_id = t.trip_id AND s.kind = 'delivery') AS load_kg,
      (SELECT COALESCE(SUM(o.cartons), 0) FROM trip_stops s JOIN orders o ON o.order_id = s.order_id WHERE s.trip_id = t.trip_id AND s.kind = 'delivery') AS load_boxes,
      (SELECT COALESCE(SUM(GREATEST(o.amount_due, 0)), 0) FROM trip_stops s JOIN orders o ON o.order_id = s.order_id WHERE s.trip_id = t.trip_id AND s.kind = 'delivery' AND s.status = 'pending' AND o.payment_terms = 'cod') AS due_now,
      v.max_kg, v.max_boxes, (SELECT g.name FROM locations g WHERE g.location_id = t.godown_id) AS godown
      FROM delivery_trips t JOIN vehicles v ON v.vehicle_id = t.vehicle_id JOIN drivers d ON d.driver_id = t.driver_id LEFT JOIN delivery_areas a ON a.area_id = t.area_id
      WHERE ${inScope('t.godown_id', gScope)} ORDER BY t.trip_id DESC LIMIT 60`);
  const [vehicles] = await db.query("SELECT vehicle_id, number, type, godown_id, max_kg, max_boxes, DATE_FORMAT(insurance_until, '%Y-%m-%d') AS insurance_until, DATE_FORMAT(fitness_until, '%Y-%m-%d') AS fitness_until FROM vehicles WHERE is_active = 1 ORDER BY sort_order, vehicle_id");
  const [drivers] = await db.query("SELECT driver_id, name, phone, emp_id, licence_no, DATE_FORMAT(licence_until, '%Y-%m-%d') AS licence_until FROM drivers WHERE is_active = 1 ORDER BY sort_order, driver_id");
  const [couriers] = await db.query('SELECT courier_id, name, tracking_url FROM couriers WHERE is_active = 1 ORDER BY sort_order, courier_id');
  const [areas] = await db.query('SELECT area_id, label FROM delivery_areas WHERE is_active = 1 ORDER BY sort_order, area_id');
  const cs = await commerceSettings.read(db);
  return {
    orders: rows.map((r) => ({ ...orderOut(r), trip_id: planned.get(r.order_no) || null })), pickups,
    trips: trips.map((t) => ({ ...t, stops: Number(t.stops), delivered: Number(t.delivered) || 0, failed: Number(t.failed) || 0, done: Number(t.done) || 0, load_kg: Number(t.load_kg), load_boxes: Number(t.load_boxes),
      due_now: Number(t.due_now), max_kg: t.max_kg === null ? null : Number(t.max_kg), max_boxes: t.max_boxes === null ? null : Number(t.max_boxes) })),
    vehicles, drivers, couriers, areas, failReasons: delivery.FAIL_REASONS, eway: { required: Boolean(cs.eway_bill_required), above: Number(cs.eway_bill_above) },
  };
});
route('post', '/commerce/trips', 'delivery:create', async (req) => {
  try { return await tx((q) => delivery.createTrip(q, { ...req.body, admin: req.admin }, by(req))); } catch (e) { throw asDelivery(e); }
}, { status: 201 });

/** a trip with its stops (an office user: any trip; a driver: only their own) */
async function tripDetail(req, tripId) {
  const [[t]] = await db.query(`SELECT t.trip_id, DATE_FORMAT(t.trip_date, '%Y-%m-%d') AS trip_date, t.status, t.cash_expected, t.cash_collected, t.cash_handed, t.end_note,
      t.started_at, t.started_by, t.ended_at, t.ended_by, t.created_by, v.number AS vehicle, v.type AS vehicle_type, v.max_kg, v.max_boxes, d.name AS driver, d.phone AS driver_phone, d.emp_id AS driver_emp, a.label AS area,
      t.godown_id, (SELECT g.name FROM locations g WHERE g.location_id = t.godown_id) AS godown
      FROM delivery_trips t JOIN vehicles v ON v.vehicle_id = t.vehicle_id JOIN drivers d ON d.driver_id = t.driver_id LEFT JOIN delivery_areas a ON a.area_id = t.area_id WHERE t.trip_id = ?`, [tripId]);
  if (!t) throw new InputError('Trip not found', 404);
  const isOffice = office(req);
  if (!isOffice && t.driver_emp !== by(req)) throw new InputError('This is not one of your trips', 403);
  const [stops] = await db.query(`SELECT s.stop_id, s.seq, s.kind, s.status, s.otp, s.receiver_name, s.photo IS NOT NULL AS has_photo, s.failed_reason, s.cash_collected, s.done_at, s.done_by, s.signed, s.kept_json, o.order_id,
      o.order_no, o.status AS order_status, o.payment_terms, o.amount_due, o.total, o.cartons, o.weight_kg, o.ship_name, o.ship_address, o.ship_town, o.ship_pincode, o.ship_phone, c.name AS customer,
      r.return_no, (SELECT GROUP_CONCAT(CONCAT(x.qty, ' x ', x.sku_code, IFNULL(CONCAT(' batch ', b.batch_no), '')) ORDER BY x.line_id SEPARATOR ', ') FROM return_items x LEFT JOIN batches b ON b.batch_id = x.batch_id WHERE x.return_id = s.return_id) AS pickup_items
      FROM trip_stops s JOIN orders o ON o.order_id = s.order_id JOIN customers c ON c.customer_id = o.customer_id LEFT JOIN returns r ON r.return_id = s.return_id WHERE s.trip_id = ? ORDER BY s.seq`, [tripId]);
  const cs = await commerceSettings.read(db);
  // phase 20 (v23): what is on board for each delivery stop (the packed lines, with the pack photo) for a short delivery
  const ids = stops.filter((s) => s.kind === 'delivery').map((s) => s.order_id);
  const [board] = ids.length ? await db.query(`SELECT i.order_id, i.sku_code, SUM(i.qty - i.back_qty) AS qty, ${docPdf.SKU_NAME} AS name, (SELECT pi.file_name FROM product_images pi WHERE pi.product_id = s.product_id ORDER BY pi.position LIMIT 1) AS image
      FROM order_items i JOIN skus s ON s.sku_code = i.sku_code ${docPdf.SKU_JOIN} WHERE i.order_id IN (?) GROUP BY i.order_id, i.sku_code, t.name, pt.name, s.product_id HAVING qty > 0 ORDER BY i.sku_code`, [ids]) : [[]];
  const kept = (s) => { if (!s.kept_json) return null; try { return typeof s.kept_json === 'string' ? JSON.parse(s.kept_json) : s.kept_json; } catch (e) { return null; } };
  return { ...t, max_kg: t.max_kg === null ? null : Number(t.max_kg), max_boxes: t.max_boxes === null ? null : Number(t.max_boxes), office: isOffice, otpOn: Boolean(cs.delivery_otp), failReasons: delivery.FAIL_REASONS, refuseReasons: delivery.REFUSE_REASONS, cashWhy: delivery.CASH_WHY, me: by(req),
    load: { kg: Math.round(stops.filter((s) => s.kind === 'delivery').reduce((a, s) => a + Number(s.weight_kg || 0), 0) * 100) / 100, boxes: stops.filter((s) => s.kind === 'delivery').reduce((a, s) => a + Number(s.cartons || 0), 0) },
    stops: stops.map(({ otp, order_id: oid, kept_json: kj, ...s }) => ({ ...s, signed: Number(s.signed) === 1, has_photo: Number(s.has_photo) === 1, amount_due: Number(s.amount_due), total: Number(s.total), cash_collected: Number(s.cash_collected),
      weight_kg: s.weight_kg === null ? null : Number(s.weight_kg), not_kept: s.status === 'refused' || s.status === 'delivered' ? kept({ kept_json: kj }) : null,
      on_board: board.filter((x) => x.order_id === oid).map((x) => ({ sku_code: x.sku_code, name: x.name, image: x.image, qty: Number(x.qty) })),
      to_collect: s.kind === 'delivery' && s.payment_terms === 'cod' ? Math.max(Number(s.amount_due), 0) : 0, ...(isOffice && s.kind === 'delivery' ? { otp } : {}) })) };
}
route('get', '/commerce/trips/:id', 'delivery:view', async (req) => tripDetail(req, Number(req.params.id)));
route('post', '/commerce/trips/:id/load', 'delivery:create', async (req) => { // phase 20: load one more order
  try { return await tx((q) => delivery.addStop(q, Number(req.params.id), (req.body || {}).order_no, by(req), req.admin)); } catch (e) { throw asDelivery(e); }
});
route('delete', '/commerce/trips/:id', 'delivery:create', async (req) => { // phase 20: a planned trip that will not go
  try { return await tx((q) => delivery.deleteTrip(q, Number(req.params.id), by(req))); } catch (e) { throw asDelivery(e); }
});
route('put', '/commerce/trips/:id/stops', 'delivery:create', async (req) => {
  try { return await tx((q) => delivery.setStops(q, Number(req.params.id), (req.body.stops || req.body.order_nos || []).map(String), by(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/trips/:id/start', 'delivery:edit', async (req) => {
  await tripDetail(req, Number(req.params.id)); // a driver only their own trip
  try { return await tx((q) => delivery.startTrip(q, Number(req.params.id), by(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/trips/:id/end', 'delivery:edit', async (req) => {
  try { return await tx((q) => delivery.endTrip(q, Number(req.params.id), req.body || {}, by(req), office(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/stops/:id/delivered', 'delivery:edit', async (req) => {
  try { return await tx((q) => delivery.stopDelivered(q, Number(req.params.id), req.body || {}, req.file ? { buffer: req.file.buffer, mimetype: req.file.mimetype } : null, by(req), office(req))); } catch (e) {
    if (e instanceof delivery.DeliveryError && e.otpWrong) throw asDelivery(await delivery.otpFailed(db, Number(req.params.id), e));
    throw asDelivery(e);
  }
}, { before: [upload(8)] });
route('post', '/commerce/stops/:id/picked-up', 'delivery:edit', async (req) => {
  try { return await tx((q) => delivery.stopPickedUp(q, Number(req.params.id), req.body || {}, req.file ? { buffer: req.file.buffer, mimetype: req.file.mimetype } : null, by(req), office(req))); } catch (e) { throw asDelivery(e); }
}, { before: [upload(8)] });
route('post', '/commerce/stops/:id/refused', 'delivery:edit', async (req) => {
  try { return await tx((q) => delivery.stopRefused(q, Number(req.params.id), req.body || {}, by(req), office(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/stops/:id/failed', 'delivery:edit', async (req) => {
  try { return await tx((q) => delivery.stopFailed(q, Number(req.params.id), req.body || {}, by(req), office(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/stops/:id/cash', 'delivery:edit', async (req) => {
  try { return await tx((q) => delivery.stopCash(q, Number(req.params.id), req.body || {}, by(req), office(req))); } catch (e) { throw asDelivery(e); }
});
route('get', '/commerce/stops/:id/photo', 'delivery:view', async (req, res) => {
  const [[s]] = await db.query('SELECT trip_id, photo, photo_type FROM trip_stops WHERE stop_id = ?', [Number(req.params.id)]);
  if (!s || !s.photo) throw new InputError('No photo', 404);
  await tripDetail(req, s.trip_id);
  res.set({ 'Content-Type': s.photo_type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline; filename="delivery-photo"' });
  res.send(s.photo);
});
// My trips (drivers): the trips of the driver linked to this admin user, open ones and today's ended ones
route('get', '/commerce/my-trips', 'delivery:view', async (req) => {
  const [rows] = await db.query(`SELECT t.trip_id, DATE_FORMAT(t.trip_date, '%Y-%m-%d') AS trip_date, t.status, v.number AS vehicle, d.name AS driver,
      (SELECT COUNT(*) FROM trip_stops s WHERE s.trip_id = t.trip_id) AS stops, (SELECT SUM(s.status <> 'pending') FROM trip_stops s WHERE s.trip_id = t.trip_id) AS done,
      (SELECT COUNT(*) FROM trip_stops s WHERE s.trip_id = t.trip_id AND s.kind = 'pickup') AS pickups
      FROM delivery_trips t JOIN drivers d ON d.driver_id = t.driver_id JOIN vehicles v ON v.vehicle_id = t.vehicle_id
      WHERE d.emp_id = ? AND (t.status IN ('planned', 'out') OR t.ended_at > UTC_TIMESTAMP() - INTERVAL 1 DAY) ORDER BY t.trip_id DESC`, [by(req)]);
  const [[me]] = await db.query('SELECT name FROM drivers WHERE emp_id = ? LIMIT 1', [by(req)]);
  return { driver: me ? me.name : null, trips: rows.map((r) => ({ ...r, stops: Number(r.stops), done: Number(r.done) || 0, pickups: Number(r.pickups) || 0 })) };
});
// after a failed delivery; courier; customer pickup. Office work: a driver (edit on Delivery without create) acts only
// on the stops of their own trips, never on an order by its number.
const officeOnly = (req) => { if (!office(req)) throw new InputError('This is office work: it needs "create" on Delivery', 403); };
route('post', '/commerce/orders/:no/reattempt', 'delivery:edit', async (req) => {
  officeOnly(req);
  try { return await tx((q) => delivery.reattempt(q, req.params.no, by(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/orders/:no/return-to-godown', 'delivery:edit', async (req) => {
  officeOnly(req);
  try { return await tx((q) => delivery.returnToGodown(q, req.params.no, req.body.reason, by(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/orders/:no/courier', 'delivery:edit', async (req) => {
  officeOnly(req);
  try { return await tx((q) => delivery.handToCourier(q, req.params.no, req.body || {}, by(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/orders/:no/courier-back', 'delivery:edit', async (req) => { // phase 20 (v23): the courier brought it back
  try { return await tx((q) => delivery.courierBack(q, req.params.no, req.body || {}, by(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/orders/:no/courier-delivered', 'delivery:edit', async (req) => {
  officeOnly(req);
  try { return await tx((q) => delivery.courierDelivered(q, req.params.no, req.body || {}, by(req))); } catch (e) { throw asDelivery(e); }
});
route('post', '/commerce/orders/:no/picked-up', 'delivery:edit', async (req) => {
  officeOnly(req);
  try { return await tx((q) => delivery.pickedUp(q, req.params.no, req.body || {}, by(req))); } catch (e) { throw asDelivery(e); }
});

// An invoice or a credit note for printing (PDF from the browser's print dialog): the snapshot, the order's lines. The data
// comes from doc-pdf.js, which also builds the same document as a PDF (the mail attachments and the downloads below).
const docPdf = require('./doc-pdf');
route('get', '/commerce/invoices/:id', 'orders:view', async (req) => {
  const inv = await docPdf.invoiceData(db, req.params.id);
  if (!inv) throw new InputError('Invoice not found', 404);
  return inv;
});
const sendPdf = (res, f) => {
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${f.filename}"`, 'Cache-Control': 'private, no-store' });
  res.send(f.buffer);
};
route('get', '/commerce/invoices/:id/pdf', 'orders:view', async (req, res) => {
  const f = await docPdf.invoicePdf(db, req.params.id);
  if (!f) throw new InputError('Invoice not found', 404);
  sendPdf(res, f);
});

// ---------------------------------------------------------------------------------------------
// Returns and refunds (docs/COMMERCE-SPEC.md 4.8, 5.5, 6.2; logic in returns.js). Section "returns": view = list and
// detail; create = new return, request photos; edit = courier AWB, decide refund / replacement / no refund; approve =
// decide refunds above the threshold, returns outside the window and "No refund" (Approvals). Receiving (scan)
// and inspecting need "edit" on Inventory (the Warehouse role), not on Returns: the warehouse never decides money.
// ---------------------------------------------------------------------------------------------
const returns = require('./returns');
const asReturn = (e) => (e instanceof returns.ReturnError || e instanceof commerce.CommerceError || e instanceof invoices.InvoiceError ? new InputError(e.message, e.status) : e);
const RETURN_OUTCOMES = { refund: 'Refund', replace: 'Replacement', none: 'No refund' };

route('get', '/commerce/returns', 'returns:view', async (req) => {
  const [gw, gp] = godowns.where('r.godown_id', godowns.viewScope(req));
  const where = [gw];
  const args = [...gp];
  const qv = (k) => (typeof req.query[k] === 'string' ? req.query[k].trim() : '');
  if (qv('order')) { where.push('o.order_no = ?'); args.push(qv('order')); }
  if (returns.STATUS_LABEL[qv('status')]) { where.push('r.status = ?'); args.push(qv('status')); }
  if (qv('status') === 'done') where.push("r.status IN ('refunded', 'replaced')"); // the list's "Refunded / Replaced" chip
  if (/^\d+$/.test(qv('reason'))) { where.push('r.reason_id = ?'); args.push(Number(qv('reason'))); }
  if (qv('outcome') === 'refund') where.push('EXISTS (SELECT 1 FROM return_items x WHERE x.return_id = r.return_id AND x.refund_qty > 0)');
  if (qv('outcome') === 'replace') where.push('EXISTS (SELECT 1 FROM return_items x WHERE x.return_id = r.return_id AND x.replace_qty > 0)');
  if (qv('outcome') === 'none') where.push('EXISTS (SELECT 1 FROM return_items x WHERE x.return_id = r.return_id AND x.none_qty > 0)');
  if (pricing.isDate(qv('from'))) { where.push(`r.created_at >= CONVERT_TZ(?, '+05:30', '+00:00')`); args.push(`${qv('from')} 00:00:00`); }
  if (pricing.isDate(qv('to'))) { where.push(`r.created_at < CONVERT_TZ(DATE_ADD(?, INTERVAL 1 DAY), '+05:30', '+00:00')`); args.push(qv('to')); }
  if (qv('q')) { where.push('(r.return_no LIKE ? OR o.order_no LIKE ? OR c.name LIKE ?)'); const like = likeOf(qv('q').slice(0, 60)); args.push(like, like, like); }
  const ownR = await ownOnly(req);
  if (ownR) { where.push('c.owner_emp_id = ?'); args.push(ownR); }
  const [rows] = await db.query(
    `SELECT r.return_no, r.godown_id, (SELECT g.code FROM locations g WHERE g.location_id = r.godown_id) AS godown_code, r.status, r.collection, r.outside_window, r.awb_no, r.created_at, r.picked_up_at, r.received_at, r.inspected_at, r.closed_at, r.requested_by,
            o.order_no, c.name AS customer, rr.label AS reason, ro.order_no AS replacement_no, ro.status AS replacement_status,
            (SELECT GROUP_CONCAT(CONCAT(x.qty, ' x ', x.sku_code, IFNULL(CONCAT('/', b.batch_no), '')) ORDER BY x.line_id SEPARATOR ', ') FROM return_items x LEFT JOIN batches b ON b.batch_id = x.batch_id WHERE x.return_id = r.return_id) AS items,
            (SELECT SUM(x.refund_qty) FROM return_items x WHERE x.return_id = r.return_id) AS refund_qty,
            (SELECT SUM(x.replace_qty) FROM return_items x WHERE x.return_id = r.return_id) AS replace_qty,
            (SELECT SUM(x.none_qty) FROM return_items x WHERE x.return_id = r.return_id) AS none_qty,
            (SELECT COALESCE(SUM(f.amount), 0) FROM refunds f WHERE f.return_id = r.return_id AND f.status = 'paid') AS refunded,
            (SELECT GROUP_CONCAT(a.kind) FROM approvals a WHERE a.ref_type = 'return' AND a.ref_id = r.return_no AND a.status = 'pending') AS waiting
       FROM returns r JOIN orders o ON o.order_id = r.order_id JOIN customers c ON c.customer_id = o.customer_id JOIN return_reasons rr ON rr.reason_id = r.reason_id
       LEFT JOIN orders ro ON ro.order_id = r.replacement_order_id
      WHERE ${where.join(' AND ')} ORDER BY r.return_id DESC LIMIT 300`, args);
  const rIn = inScope('r.godown_id', godowns.viewScope(req));
  const [counts] = ownR ? await db.query(`SELECT r.status, COUNT(*) AS n FROM returns r JOIN orders o ON o.order_id = r.order_id JOIN customers c ON c.customer_id = o.customer_id WHERE c.owner_emp_id = ? AND ${rIn} GROUP BY r.status`, [ownR])
    : await db.query(`SELECT r.status, COUNT(*) AS n FROM returns r WHERE ${rIn} GROUP BY r.status`);
  const [reasons] = await db.query('SELECT reason_id, label FROM return_reasons ORDER BY sort_order, reason_id');
  return {
    rows: rows.map((r) => ({ ...r, status_label: returns.STATUS_LABEL[r.status], collection_label: returns.COLLECTION[r.collection], refunded: Number(r.refunded),
      outcomes: Object.keys(RETURN_OUTCOMES).filter((k) => Number(r[`${k}_qty`]) > 0), waiting: r.waiting ? r.waiting.split(',').map((k) => (approvals.KINDS[k] || {}).label || k) : [] })),
    counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])), statuses: returns.STATUS_LABEL, reasons, outcomes: RETURN_OUTCOMES,
  };
});

/** what can be returned from a delivered order, the reasons and the window (the New return form) */
route('get', '/commerce/orders/:no/returnable', 'returns:create', async (req) => {
  const [[o]] = await db.query(`SELECT order_id, order_no, status, delivery_kind, DATE_FORMAT(CONVERT_TZ(delivered_at, '+00:00', '+05:30'), '%Y-%m-%d') AS delivered_on,
      DATEDIFF(DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30')), DATE(CONVERT_TZ(delivered_at, '+00:00', '+05:30'))) AS days FROM orders WHERE order_no = ?`, [req.params.no]);
  if (!o) throw new InputError('Order not found', 404);
  const cs = await commerceSettings.read(db);
  const [reasons] = await db.query('SELECT reason_id, label, needs_photo FROM return_reasons WHERE is_active = 1 ORDER BY sort_order, reason_id');
  return { order_no: o.order_no, status: o.status, delivered_on: o.delivered_on, days: Number(o.days), window_days: Number(cs.return_window_days) || 0,
    outside_rule: cs.return_outside_window, lines: o.status === 'delivered' ? await returns.returnable(db, o.order_id) : [], reasons, collections: returns.COLLECTION };
});
route('post', '/commerce/orders/:no/returns', 'returns:create', async (req) => {
  try { return await tx((q) => returns.createReturn(q, req.params.no, req.body || {}, by(req))); } catch (e) { throw asReturn(e); }
}, { status: 201 });

route('get', '/commerce/returns/:no', 'returns:view', async (req) => {
  const [[r]] = await db.query(
    `SELECT r.return_id, r.return_no, r.status, r.reason_id, r.reason_note, DATE_FORMAT(r.delivered_on, '%Y-%m-%d') AS delivered_on, r.window_days, r.outside_window, r.collection,
            r.courier_id, r.awb_no, r.picked_up_at, r.picked_up_by, r.received_at, r.received_by, r.inspected_at, r.inspected_by, r.inspect_note, r.refund_method, r.no_refund_reason, r.cashback_reversed,
            r.requested_by, r.created_at, r.closed_at, rr.label AS reason, o.order_id, o.order_no, o.gst_type, o.payment_terms, o.payment_status, o.amount_paid, o.amount_due, o.total AS order_total,
            o.ship_name, o.ship_address, o.ship_town, o.ship_pincode, o.ship_phone, c.customer_id, c.name AS customer, c.phone, cr.name AS courier, cr.tracking_url,
            ro.order_no AS replacement_no, ro.status AS replacement_status
       FROM returns r JOIN orders o ON o.order_id = r.order_id JOIN customers c ON c.customer_id = o.customer_id JOIN return_reasons rr ON rr.reason_id = r.reason_id
       LEFT JOIN couriers cr ON cr.courier_id = r.courier_id LEFT JOIN orders ro ON ro.order_id = r.replacement_order_id WHERE r.return_no = ?`, [req.params.no]);
  if (!r) throw new InputError('Return not found', 404);
  const lines = await returns.receiveState(db, r.return_id);
  const [hist] = await db.query('SELECT status, note, emp_id, created_at FROM return_history WHERE return_id = ? ORDER BY id', [r.return_id]);
  const [photos] = await db.query('SELECT photo_id, kind, emp_id, created_at FROM return_photos WHERE return_id = ? ORDER BY photo_id', [r.return_id]);
  const [scans] = await db.query('SELECT scan_id, code, qty, result, message, emp_id, created_at FROM return_scans WHERE return_id = ? ORDER BY scan_id DESC LIMIT 40', [r.return_id]);
  const [refunds] = await db.query(`SELECT f.refund_id, f.method, f.mode, f.reference, f.amount, f.status, f.approval_id, f.emp_id, f.created_at, f.paid_at, cn.credit_note_no, cn.invoice_id
      FROM refunds f LEFT JOIN credit_notes cn ON cn.credit_note_id = f.credit_note_id WHERE f.return_id = ? ORDER BY f.refund_id`, [r.return_id]);
  const [cns] = await db.query(`SELECT cn.credit_note_id, cn.credit_note_no, cn.invoice_id, i.invoice_no, cn.taxable, cn.cgst, cn.sgst, cn.igst, cn.round_off, cn.total, cn.issued_at
      FROM credit_notes cn JOIN invoices i ON i.invoice_id = cn.invoice_id WHERE cn.return_id = ? ORDER BY cn.credit_note_id`, [r.return_id]);
  const [appr] = await db.query("SELECT approval_id, kind, status, summary, amount, requested_by, decided_by, note FROM approvals WHERE ref_type = 'return' AND ref_id = ? ORDER BY approval_id", [r.return_no]);
  const [stops] = await db.query(`SELECT s.stop_id, s.trip_id, s.status, s.receiver_name, s.failed_reason, s.done_at, t.status AS trip_status, d.name AS driver, v.number AS vehicle
      FROM trip_stops s JOIN delivery_trips t ON t.trip_id = s.trip_id JOIN drivers d ON d.driver_id = t.driver_id JOIN vehicles v ON v.vehicle_id = t.vehicle_id WHERE s.return_id = ? ORDER BY s.stop_id`, [r.return_id]);
  const [couriers] = await db.query('SELECT courier_id, name FROM couriers WHERE is_active = 1 ORDER BY sort_order, courier_id');
  const cs = await commerceSettings.read(db);
  const amt = (x) => (x === null || x === undefined ? x : Number(x));
  return {
    ...r, status_label: returns.STATUS_LABEL[r.status], collection_label: returns.COLLECTION[r.collection], outside_window: Number(r.outside_window) === 1,
    amount_paid: amt(r.amount_paid), amount_due: amt(r.amount_due), order_total: amt(r.order_total),
    tracking_link: r.tracking_url && r.awb_no ? r.tracking_url.replace('{awb}', encodeURIComponent(r.awb_no)) : null,
    lines: lines.map((l) => ({ ...l, left: returns.leftOf(l), resell_state: l.resell_approval_id ? ((appr.find((a) => a.approval_id === l.resell_approval_id) || {}).status || null) : null })), history: hist, photos, scans, couriers, trips: stops,
    refunds: refunds.map((f) => ({ ...f, amount: Number(f.amount) })), credit_notes: cns.map((c) => ({ ...c, total: Number(c.total), taxable: Number(c.taxable), cgst: Number(c.cgst), sgst: Number(c.sgst), igst: Number(c.igst), round_off: Number(c.round_off) })),
    approvals: appr.map((a) => ({ ...a, kind_label: (approvals.KINDS[a.kind] || {}).label || a.kind })),
    waiting: appr.filter((a) => a.status === 'pending').map((a) => a.kind),
    methods: returns.METHODS, modes: commerce.modesOffered(cs), modeLabels: commerce.MODES,
    refundRule: { on: Boolean(cs.approve_refund_on), above: Number(cs.approve_refund_above) }, noRefundApproval: cs.approve_no_refund !== false, resell_on: Boolean(cs.returned_resell),
    can: { receive: canDo(req, 'inventory', 'edit'), inspect: canDo(req, 'returns', 'inspect'), decide: canDo(req, 'returns', 'edit'), photo: canDo(req, 'returns', 'create') || canDo(req, 'inventory', 'edit') },
  };
});
route('post', '/commerce/returns/:no/photos', 'returns:view', async (req) => {
  const kind = String(req.body.kind || 'request');
  if (kind === 'request' && !canDo(req, 'returns', 'create')) throw new InputError('Adding photos to a return needs "create" on Returns', 403);
  if (kind === 'inspect' && !canDo(req, 'inventory', 'edit')) throw new InputError('Inspection photos need "edit" on Inventory', 403);
  if (kind === 'pickup') throw new InputError('The pickup photo is taken by the driver on the trip');
  try { return await tx((q) => returns.addPhoto(q, req.params.no, kind, req.file, by(req))); } catch (e) { throw asReturn(e); }
}, { before: [upload(8)], status: 201 });
route('get', '/commerce/return-photos/:id', 'returns:view', async (req, res) => {
  const [[p]] = await db.query('SELECT photo, photo_type FROM return_photos WHERE photo_id = ?', [Number(req.params.id)]);
  if (!p) throw new InputError('No photo', 404);
  res.set({ 'Content-Type': p.photo_type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline; filename="return-photo"' });
  res.send(p.photo);
});
route('post', '/commerce/returns/:no/courier', 'returns:edit', async (req) => {
  try { return await tx((q) => returns.setCourier(q, req.params.no, req.body || {}, by(req))); } catch (e) { throw asReturn(e); }
});
route('post', '/commerce/returns/:no/scan', 'inventory:edit', async (req) => {
  try { return await tx((q) => returns.receiveScan(q, req.params.no, req.body.code, by(req))); } catch (e) { throw asReturn(e); }
});
// phase 23: inspecting is its own right (Returns: Inspect returns; v23 the Supervisor inspects), receiving stays Inventory edit
route('post', '/commerce/returns/:no/inspect', 'returns:inspect', async (req) => {
  try { return await tx((q) => returns.inspect(q, req.params.no, req.body || {}, by(req))); } catch (e) { throw asReturn(e); }
});
// phase 22 (v23 12.8): the resell packs whose "back to Good" was rejected are inspected again
route('post', '/commerce/returns/:no/reinspect', 'returns:inspect', async (req) => {
  try { return await tx((q) => returns.reinspect(q, req.params.no, req.body || {}, by(req))); } catch (e) { throw asReturn(e); }
});
route('post', '/commerce/returns/:no/decide', 'returns:edit', async (req) => {
  try { return await tx((q) => returns.decide(q, req.params.no, req.body || {}, by(req))); } catch (e) { throw asReturn(e); }
});
// Recheck: Returned (R) packs back to good stock (only when Commerce settings allow resale; always through approval)
route('post', '/commerce/stock/recheck', 'inventory:edit', async (req) => {
  try { return await tx(async (q) => returns.recheckRequest(q, { ...req.body, godown_id: await godowns.resolve(q, req, req.body.godown_id) }, by(req))); } catch (e) { throw asReturn(e); }
}, { status: 201 });

// A credit note for printing: the invoice snapshot (seller, buyer, GST type) and the credit note's own lines
route('get', '/commerce/credit-notes/:id', 'any', async (req) => {
  if (!await commerceOn()) throw new InputError('Commerce is switched off (Settings > Commerce settings)', 404);
  if (!canDo(req, 'orders') && !canDo(req, 'returns')) throw new InputError('Credit notes need "view" on Orders or Returns', 403);
  const cn = await docPdf.creditNoteData(db, req.params.id);
  if (!cn) throw new InputError('Credit note not found', 404);
  return cn;
});
route('get', '/commerce/credit-notes/:id/pdf', 'any', async (req, res) => {
  if (!await commerceOn()) throw new InputError('Commerce is switched off (Settings > Commerce settings)', 404);
  if (!canDo(req, 'orders') && !canDo(req, 'returns')) throw new InputError('Credit notes need "view" on Orders or Returns', 403);
  const f = await docPdf.creditNotePdf(db, req.params.id);
  if (!f) throw new InputError('Credit note not found', 404);
  sendPdf(res, f);
});

// ---------------------------------------------------------------------------------------------
// Reports (docs/COMMERCE-SPEC.md 10; logic in reports.js). One Reports area: period (India dates), filters, totals, a
// chart where useful, Excel and print on every report. Each report needs view on its own section; costs and margins
// need the role's See cost (and view on Reports for the Margin report). Every report counts the godowns in view
// (godowns.viewScope: the header picker's one, else all of the person's).
// ---------------------------------------------------------------------------------------------
const reports = require('./reports');
const seesCosts = (req) => seesCost(req);
const REPORTS = { // in the order of the business: what was sold, what it earned, its GST, what is owed, stock, delivery, returns, promotions
  sales: { label: 'Sales', section: 'Orders', can: (req) => canDo(req, 'orders'), run: (q, p) => reports.sales(q, p) },
  margin: { label: 'Margin', section: 'Reports + See cost', can: (req) => canDo(req, 'reports') && seesCosts(req), run: (q, p) => reports.margin(q, p) },
  gst: { label: 'GST (GSTR-1)', section: 'Reports', can: (req) => canDo(req, 'reports'), run: (q, p) => reports.gst(q, p) },
  receivables: { label: 'Receivables', section: 'Customers', can: (req) => canDo(req, 'customers'), run: (q, p) => reports.receivables(q, p) },
  stock: { label: 'Stock', section: 'Inventory', can: (req) => canDo(req, 'inventory'), run: (q, p, req) => reports.stockReport(q, p, { seesCost: seesCosts(req) }) },
  delivery: { label: 'Delivery', section: 'Delivery', can: (req) => canDo(req, 'delivery'), run: (q, p) => reports.deliveryReport(q, p) },
  returns: { label: 'Returns', section: 'Returns', can: (req) => canDo(req, 'returns'), run: (q, p) => reports.returnsReport(q, p) },
  promotions: { label: 'Promotions and wallet', section: 'Promotions', can: (req) => canDo(req, 'promotions'), run: (q, p) => reports.promotionsReport(q, p) },
  accounting: { label: 'Accounting export', section: 'Reports', can: (req) => canDo(req, 'reports'), run: null },
};
/** the period and filters of a report request (this month by default) */
function reportParams(req) {
  const today = pricing.istToday();
  const from = pricing.isDate(String(req.query.from || '')) ? String(req.query.from) : `${today.slice(0, 8)}01`;
  const to = pricing.isDate(String(req.query.to || '')) ? String(req.query.to) : today;
  if (to < from) throw new InputError('To: on or after From');
  const pick = (k) => (typeof req.query[k] === 'string' ? req.query[k].trim().slice(0, 40) : '');
  return { from, to, group: pick('group'), type: pick('type'), owner: pick('owner'), by: pick('by'), view: pick('view'), days: pick('days'), scope: godowns.viewScope(req) };
}
function reportOf(req) {
  const r = REPORTS[req.params.key];
  if (!r || !r.run) throw new InputError('No such report', 404);
  if (!r.can(req)) throw new InputError(`This report needs view on ${r.section}`, 403);
  return r;
}
/** own customers only (Commerce setting): Sales of their own customers; the other reports cover every customer */
async function scopeReport(req, p) {
  const own = await ownOnly(req);
  if (!own) return p;
  if (req.params.key !== 'sales') throw new InputError('Your role sees only its own customers: of the reports, only Sales (your customers)', 403);
  return { ...p, owner: own };
}
route('get', '/commerce/reports', 'any', async (req) => ({
  reports: await (async () => { const own = await ownOnly(req); return Object.entries(REPORTS).map(([key, r]) => ({ key, label: r.label, section: r.section, allowed: r.can(req) && (key === 'sales' || !own) })); })(),
  groups: reports.SALES_GROUPS, marginBy: reports.MARGIN_BY, stockViews: reports.STOCK_VIEWS, types: await customers.types(db), owners: await adminPeople(db),
  seesCosts: seesCosts(req), accounting: (await commerceSettings.read(db)).accounting_export,
}), { before: [commerceGate] });
route('get', '/commerce/reports/:key', 'any', async (req) => {
  const r = reportOf(req);
  const p = await scopeReport(req, reportParams(req));
  return { key: req.params.key, label: r.label, ...p, ...(await r.run(db, p, req)) };
}, { before: [commerceGate] });
const GST_DATE_TEXT = new Set(['date']);
route('get', '/commerce/reports/:key/export.xlsx', 'reports:export', async (req, res) => { // phase 23 (v23 16.4): Export follows the Export right on Reports
  const r = reportOf(req);
  const p = await scopeReport(req, reportParams(req));
  const data = await r.run(db, p, req);
  const filters = [`${p.from} to ${p.to}`, ...['group', 'type', 'owner', 'by', 'view', 'days'].filter((k) => p[k]).map((k) => `${k}: ${p[k]}`)].join(', ');
  const wb = theme.newWorkbook(`dFresh ${r.label}`);
  const meta = { exportedBy: await exportedBy(req), filters };
  theme.notesSheet(wb, 'Read_Me', { ...meta, title: `dFresh ${r.label}`, lines: [[`${r.label}: ${p.from} to ${p.to}`, true], [''], ...(data.notes || []).map((n) => [`• ${n}`]),
    ...(data.checks || []).map((c) => [`• Check: ${c.label}: ${c.value} (${c.detail}) - ${c.ok ? 'OK' : 'DIFFERENT'}`])] });
  for (const t of data.tables) {
    if (req.params.key === 'gst' && t.portal) {
      // the GST offline tool's layout: summary rows 1-3, its column names on row 4, the data from row 5
      const ws = wb.addWorksheet(t.portal);
      const cols = t.columns.slice(0, t.portalCols);
      ws.getRow(1).values = [`Summary For ${t.portal.toUpperCase()}`];
      ws.getRow(2).values = cols.map((c) => (t.totals[c.key] !== undefined ? 'Total' : ''));
      ws.getRow(3).values = cols.map((c) => (t.totals[c.key] !== undefined ? t.totals[c.key] : ''));
      ws.getRow(4).values = cols.map((c) => c.label);
      ws.getRow(4).font = { bold: true };
      t.rows.forEach((row, i) => { ws.getRow(5 + i).values = cols.map((c) => (row[c.key] === undefined || row[c.key] === null ? '' : row[c.key])); });
      cols.forEach((c, i) => { ws.getColumn(i + 1).width = Math.max(12, c.label.length + 2); });
      continue;
    }
    theme.tableSheet(wb, t.title.replace(/[^A-Za-z0-9 ]/g, '').slice(0, 31) || t.key, {
      ...meta, title: `${r.label}: ${t.title}`,
      columns: t.columns.map((c) => ({ header: c.label, type: ['num', 'money', 'pct'].includes(c.type) ? 'number' : GST_DATE_TEXT.has(c.type) ? 'text' : 'text' })),
      rows: [...t.rows.map((row) => t.columns.map((c) => (row[c.key] === undefined ? null : row[c.key]))), ...(Object.keys(t.totals || {}).length ? [t.columns.map((c, i) => (i === 0 ? 'Total' : t.totals[c.key] ?? null))] : [])],
    });
  }
  const bytes = await theme.send(res, wb, `dFresh_${r.label.replace(/[^A-Za-z0-9]+/g, '_')}_${p.from}_${p.to}.xlsx`);
  await audit(null, { empId: by(req), action: 'export', entity: 'report', entityId: req.params.key, after: { ...p, bytes } });
});
// Accounting export: sales, receipts, credit notes (and refunds, wallet use) as a CSV journal; Tally / Zoho later (setting)
route('get', '/commerce/reports/accounting/journal.csv', 'reports:export', async (req, res) => {
  const p = reportParams(req);
  const rows = await reports.journal(db, p);
  const head = ['Date', 'Voucher type', 'Voucher no', 'Party', 'Party GSTIN', 'Ledger', 'Debit', 'Credit', 'Narration'];
  const body = csv.stringify([head, ...rows.map((x) => [x.date, x.type, x.no, x.party, x.gstin, x.ledger, x.debit, x.credit, x.narration])]);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="dfresh-journal-${p.from}-${p.to}.csv"`, 'Cache-Control': 'no-store' });
  res.send(`\ufeff${body}`);
  await audit(null, { empId: by(req), action: 'export', entity: 'report', entityId: 'journal', after: { ...p, lines: rows.length } });
});
route('get', '/commerce/reports/accounting/preview', 'reports:view', async (req) => {
  const p = reportParams(req);
  const rows = await reports.journal(db, p);
  const dr = rows.reduce((a, x) => a + (Number(x.debit) || 0), 0); const cr = rows.reduce((a, x) => a + (Number(x.credit) || 0), 0);
  const byType = {}; rows.forEach((x) => { byType[x.type] = byType[x.type] || new Set(); byType[x.type].add(x.no); });
  return { ...p, lines: rows.slice(0, 200), count: rows.length, debit: Math.round(dr * 100) / 100, credit: Math.round(cr * 100) / 100,
    vouchers: Object.entries(byType).map(([type, set]) => ({ type, n: set.size })), format: (await commerceSettings.read(db)).accounting_export };
});

// ---------------------------------------------------------------------------------------------
// Customers (CRM, docs/COMMERCE-SPEC.md 4.5; logic in customers.js, Excel in customer-excel.js). Section "customers":
// view = list, drawer, timeline, statement, follow-ups; create = new customer, convert a lead, Excel import of new
// ones; edit = everything on a customer (addresses, contacts, tags, status, owner, activity, follow-ups, credit, its
// own price list and a merge: the last three may wait for approval); approve = decide those (Approvals).
// With the Commerce setting own_customers_only, the roles listed there see only the customers they own and their orders.
// ---------------------------------------------------------------------------------------------
const customers = require('./customers');
const customerExcel = require('./customer-excel');
const asCustomer = (e) => {
  if (!(e instanceof customers.CustomerError)) return e;
  const err = new InputError(e.message, e.status);
  if (e.code) { err.code = e.code; err.fields = e.fields; }
  return err;
};
/** the emp_id this user is limited to (own customers only: the role's "Own customers only"), or null */
async function ownOnly(req) { return customers.ownScope(req.admin); }
/** 404 / 403 unless this user may see the customer (its godown in view; own customers only: theirs) */
async function seeCustomer(req, id) {
  const [[c]] = await db.query('SELECT customer_id, owner_emp_id, godown_id FROM customers WHERE customer_id = ?', [Number(id)]);
  if (!c) throw new InputError('Customer not found', 404);
  godowns.assertSees(req, c.godown_id, 'Customer not found');
  const own = await ownOnly(req);
  if (own && c.owner_emp_id !== own) throw new InputError('This customer belongs to another sales owner', 403);
  return c;
}
// Every route keyed by an order no., return no., invoice, credit note, return photo, customer, trip, stop, count or
// write-off id checks, before the route runs, that the record is in a godown this request may see (else 404, as if it
// did not exist: godowns.assertSees) and, for own customers only, that its customer is the user's (security review M1).
// The path says what the id is; a record that does not exist is left to the route (its own 404).
const SCOPED = [
  [/^\/admin\/commerce\/(orders|packing)\/[^/]+/, 'no', 'SELECT customer_id, godown_id FROM orders WHERE order_no = ?'],
  [/^\/admin\/commerce\/returns\/[^/]+/, 'no', 'SELECT o.customer_id, r.godown_id FROM returns r JOIN orders o ON o.order_id = r.order_id WHERE r.return_no = ?'],
  [/^\/admin\/commerce\/invoices\/\d+/, 'id', 'SELECT o.customer_id, o.godown_id FROM invoices i JOIN orders o ON o.order_id = i.order_id WHERE i.invoice_id = ?'],
  [/^\/admin\/commerce\/credit-notes\/\d+/, 'id', 'SELECT o.customer_id, o.godown_id FROM credit_notes cn JOIN invoices i ON i.invoice_id = cn.invoice_id JOIN orders o ON o.order_id = i.order_id WHERE cn.credit_note_id = ?'],
  [/^\/admin\/commerce\/return-photos\/\d+/, 'id', 'SELECT o.customer_id, r.godown_id FROM return_photos p JOIN returns r ON r.return_id = p.return_id JOIN orders o ON o.order_id = r.order_id WHERE p.photo_id = ?'],
  [/^\/admin\/commerce\/customers\/\d+/, 'id', 'SELECT customer_id, godown_id FROM customers WHERE customer_id = ?'],
  [/^\/admin\/commerce\/trips\/\d+/, 'id', 'SELECT NULL AS customer_id, godown_id FROM delivery_trips WHERE trip_id = ?'],
  [/^\/admin\/commerce\/stops\/\d+/, 'id', 'SELECT NULL AS customer_id, t.godown_id FROM trip_stops s JOIN delivery_trips t ON t.trip_id = s.trip_id WHERE s.stop_id = ?'],
  [/^\/admin\/commerce\/counts\/\d+/, 'id', 'SELECT NULL AS customer_id, godown_id FROM stock_counts WHERE count_id = ?'],
  [/^\/admin\/commerce\/write-offs\/\d+/, 'id', 'SELECT NULL AS customer_id, godown_id FROM write_offs WHERE write_off_id = ?'],
];
for (const name of ['no', 'id']) {
  router.param(name, async (req, res, next, value) => {
    try {
      const hit = SCOPED.find(([re, n]) => n === name && re.test(req.path));
      if (!hit || !req.admin) return next();
      const [[row]] = await db.query(hit[2], [value]);
      if (!row) return next();
      godowns.assertSees(req, row.godown_id);
      if (row.customer_id && await ownOnly(req)) await seeCustomer(req, row.customer_id);
      return next();
    } catch (e) { return next(e); }
  });
}
const likeOf = (term) => `%${String(term).replace(/[%_\\]/g, (c) => `\\${c}`)}%`; // a LIKE pattern with % and _ typed as text
/** admin users with their names (staff table: first and last name only) */
async function adminPeople(q) {
  const [rows] = await q.query(`SELECT a.emp_id, TRIM(CONCAT(COALESCE(e.emp_first_name, ''), ' ', COALESCE(e.emp_last_name, ''))) AS name
      FROM admin_users a LEFT JOIN staff e ON e.emp_id = a.emp_id WHERE a.is_active = 1 ORDER BY name, a.emp_id`);
  return rows.map((r) => ({ emp_id: r.emp_id, name: r.name || r.emp_id }));
}

// The list. Filters: q (CUS no., name, business, phone, GSTIN), type, status (default: not merged), town, tag, owner,
// no_order_days (no order in N days, or never), outstanding_min, wallet_min, segment (saved filters).
const CUSTOMER_LIST = `SELECT c.customer_id, c.customer_no, c.godown_id, (SELECT g.code FROM locations g WHERE g.location_id = c.godown_id) AS godown_code, c.name, c.business_name, c.phone, c.email, c.type_key, ct.label AS type_label, c.status, c.hold_reason, c.source,
       c.owner_emp_id, c.price_list, c.credit_days, c.credit_limit, c.lead_id, c.created_at,
       (SELECT a.town FROM customer_addresses a WHERE a.customer_id = c.customer_id AND a.kind = 'shipping' AND a.is_default = 1 AND a.is_active = 1 LIMIT 1) AS town,
       (SELECT GROUP_CONCAT(g.tag ORDER BY g.tag) FROM customer_tags g WHERE g.customer_id = c.customer_id) AS tags,
       (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.customer_id AND o.status <> 'cancelled') AS orders,
       (SELECT MAX(o.created_at) FROM orders o WHERE o.customer_id = c.customer_id AND o.status <> 'cancelled') AS last_order,
       (SELECT COALESCE(SUM(o.amount_due), 0) FROM orders o WHERE o.customer_id = c.customer_id AND o.status <> 'cancelled' AND o.amount_due > 0) AS outstanding,
       (SELECT COUNT(*) FROM invoices i JOIN orders o ON o.order_id = i.order_id WHERE o.customer_id = c.customer_id AND ${commerce.OVERDUE_SQL}) AS overdue,
       (SELECT COALESCE(SUM(w.amount), 0) FROM wallet_entries w WHERE w.customer_id = c.customer_id) AS wallet,
       (SELECT MIN(f.due_on) FROM follow_ups f WHERE f.customer_id = c.customer_id AND f.status = 'open') AS next_follow_up
  FROM customers c JOIN customer_types ct ON ct.type_key = c.type_key`;
async function customerRows(req, filters) {
  const f = filters || {};
  const [gw, gp] = godowns.where('c.godown_id', godowns.viewScope(req));
  const where = [gw]; const args = [...gp]; const having = [];
  const own = await ownOnly(req);
  if (own) { where.push('c.owner_emp_id = ?'); args.push(own); }
  if (f.status === 'merged') where.push('c.merged_into IS NOT NULL');
  else { where.push('c.merged_into IS NULL'); if (customers.STATUS[f.status]) { where.push('c.status = ?'); args.push(f.status); } if (f.status === 'held') where.push("c.status IN ('hold', 'blocked')"); }
  if (f.q) {
    const like = likeOf(String(f.q).trim().slice(0, 60)); const digits = String(f.q).replace(/\D/g, '');
    where.push(`(c.customer_no LIKE ? OR c.name LIKE ? OR c.business_name LIKE ?${digits.length >= 4 ? ' OR c.phone_digits LIKE ?' : ''}
      OR EXISTS (SELECT 1 FROM customer_addresses a WHERE a.customer_id = c.customer_id AND a.gstin LIKE ?))`);
    args.push(like, like, like, ...(digits.length >= 4 ? [`%${digits}%`] : []), like);
  }
  if (f.type) { where.push('c.type_key = ?'); args.push(String(f.type)); }
  if (f.owner) { if (f.owner === 'none') where.push('c.owner_emp_id IS NULL'); else { where.push('c.owner_emp_id = ?'); args.push(String(f.owner)); } }
  if (f.tag) { where.push('EXISTS (SELECT 1 FROM customer_tags g WHERE g.customer_id = c.customer_id AND g.tag = ?)'); args.push(String(f.tag).toLowerCase()); }
  if (f.town) { where.push("EXISTS (SELECT 1 FROM customer_addresses a WHERE a.customer_id = c.customer_id AND a.is_active = 1 AND a.town = ?)"); args.push(String(f.town)); }
  if (Number(f.no_order_days) > 0) {
    where.push(`NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.customer_id AND o.status <> 'cancelled' AND o.created_at >= UTC_TIMESTAMP() - INTERVAL ? DAY)`);
    args.push(Number(f.no_order_days));
  }
  if (Number(f.outstanding_min) > 0) { having.push('outstanding >= ?'); }
  if (Number(f.wallet_min) > 0) { having.push('wallet >= ?'); }
  const [rows] = await db.query(`${CUSTOMER_LIST} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ${having.length ? `HAVING ${having.join(' AND ')}` : ''} ORDER BY c.name LIMIT 1000`,
    [...args, ...(Number(f.outstanding_min) > 0 ? [Number(f.outstanding_min)] : []), ...(Number(f.wallet_min) > 0 ? [Number(f.wallet_min)] : [])]);
  return rows.map((r) => ({ ...r, tags: r.tags ? r.tags.split(',') : [], orders: Number(r.orders), outstanding: Number(r.outstanding), overdue: Number(r.overdue), wallet: Number(r.wallet),
    credit_limit: Number(r.credit_limit), status_label: customers.STATUS_ALL[r.status] }));
}
const FILTER_KEYS = ['q', 'type', 'status', 'town', 'tag', 'owner', 'no_order_days', 'outstanding_min', 'wallet_min'];
async function filtersOf(req) {
  const f = Object.fromEntries(FILTER_KEYS.map((k) => [k, typeof req.query[k] === 'string' ? req.query[k].trim() : '']).filter(([, v]) => v));
  if (req.query.segment) {
    const [[sg]] = await db.query('SELECT filters FROM customer_segments WHERE segment_id = ?', [Number(req.query.segment)]);
    if (!sg) throw new InputError('No such segment', 404);
    return { ...JSON.parse(sg.filters), ...f };
  }
  return f;
}

route('get', '/commerce/customers', 'customers:view', async (req) => {
  const filters = await filtersOf(req);
  const rows = await customerRows(req, filters);
  const [segments] = await db.query('SELECT segment_id, name, filters, created_by FROM customer_segments ORDER BY name');
  const [tags] = await db.query('SELECT tag, COUNT(*) AS n FROM customer_tags GROUP BY tag ORDER BY tag');
  const [towns] = await db.query("SELECT DISTINCT town FROM customer_addresses WHERE is_active = 1 AND town IS NOT NULL AND town <> '' ORDER BY town");
  return { rows, filters, segments: segments.map((x) => ({ ...x, filters: JSON.parse(x.filters) })), tags: tags.map((x) => ({ tag: x.tag, n: Number(x.n) })), towns: towns.map((x) => x.town),
    types: await customers.types(db), owners: await adminPeople(db), statuses: customers.STATUS, ownOnly: Boolean(await ownOnly(req)), sources: await commerceSettings.orderSources(db) };
});
route('post', '/commerce/segments', 'customers:view', async (req) => {
  const name = String(req.body.name || '').trim().slice(0, 80);
  if (!name) throw new InputError('Name the segment');
  const f = Object.fromEntries(Object.entries(req.body.filters || {}).filter(([k, v]) => FILTER_KEYS.includes(k) && String(v).trim()).map(([k, v]) => [k, String(v).trim()]));
  if (!Object.keys(f).length) throw new InputError('Set at least one filter first');
  const [[had]] = await db.query('SELECT segment_id FROM customer_segments WHERE name = ?', [name]);
  if (had) throw new InputError(`A segment "${name}" exists already`, 409);
  const [ins] = await db.query('INSERT INTO customer_segments (name, filters, created_by) VALUES (?, ?, ?)', [name, JSON.stringify(f), by(req)]);
  await audit(null, { empId: by(req), action: 'create', entity: 'segment', entityId: String(ins.insertId), after: { name, filters: f } });
  return { segment_id: ins.insertId };
}, { status: 201 });
route('delete', '/commerce/segments/:id', 'customers:edit', async (req) => {
  const [[sg]] = await db.query('SELECT name, filters FROM customer_segments WHERE segment_id = ?', [Number(req.params.id)]);
  if (!sg) throw new InputError('No such segment', 404);
  await db.query('DELETE FROM customer_segments WHERE segment_id = ?', [Number(req.params.id)]);
  await audit(null, { empId: by(req), action: 'delete', entity: 'segment', entityId: String(req.params.id), before: sg });
  return { deleted: true };
});

// Excel: export the filtered list; import = dry run first, Apply only that file (fingerprint), checked again
route('get', '/commerce/customers/export.xlsx', 'customers:export', async (req, res) => {
  const filters = await filtersOf(req);
  const rows = await customerRows(req, filters);
  const wb = await customerExcel.buildWorkbook(db, rows, { who: await exportedBy(req), filters: Object.keys(filters).length ? Object.entries(filters).map(([k, v]) => `${k}: ${v}`).join(', ') : null });
  const bytes = await theme.send(res, wb, `dFresh_Customers_${theme.istStamp(new Date(), false)}.xlsx`);
  await audit(null, { empId: by(req), action: 'export', entity: 'customer', after: { filters, rows: rows.length, bytes } });
});
route('post', '/commerce/customers/import', 'customers:create', async (req) => {
  if (!req.file) throw new InputError('Choose the .xlsx file');
  if (!canDo(req, 'customers', 'edit')) throw new InputError('The import needs create and edit on Customers', 403);
  const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
  try {
    const own = await ownOnly(req); // own customers only: other owners' rows are refused, new ones are theirs
    if (req.query.dryRun !== '0') { const { plan, ...report } = await customerExcel.diffWorkbook(db, req.file.buffer, { own, scope: godowns.viewScope(req) }); return { dryRun: true, fileHash, ...report }; }
    if (req.query.hash !== fileHash) throw new InputError('This file is not the one that passed the dry run. Run the dry run again.');
    return await tx(async (q) => {
      const { plan, ...report } = await customerExcel.diffWorkbook(q, req.file.buffer, { own, scope: godowns.viewScope(req) });
      if (!report.ok) throw new InputError(`Fix the ${report.errors.length} error(s) first (run the dry run again): ${report.errors.slice(0, 3).join(' | ')}`);
      const applied = await customerExcel.applyPlan(q, plan, by(req), await godowns.resolve(q, req, req.query.godown_id)); // new customers: the chosen (or default) godown
      await audit(q, { empId: by(req), action: 'import', entity: 'customer', after: { ...report.summary, created: applied.created } });
      return { dryRun: false, fileHash, applied, ...report };
    });
  } catch (e) { throw asCustomer(e); }
}, { before: [commerceGate, upload(5)] });

// New customer typed in the admin (also from New order): the customer, its billing address (+ shipping, or the same),
// contacts, tags. Duplicate phone / e-mail / GSTIN answers 409 code 'duplicate' with that customer.
route('post', '/commerce/customers', 'customers:create', async (req) => {
  const own = await ownOnly(req);
  const { lead_id: _lead, ...body } = req.body || {}; // eslint-disable-line no-unused-vars
  try { return await tx(async (q) => customers.createCustomer(q, { ...body, owner_emp_id: own || body.owner_emp_id, godown_id: await godowns.resolve(q, req, body.godown_id) }, by(req), { admin: req.admin })); } catch (e) { throw asCustomer(e); }
}, { status: 201 });

// duplicate pairs (same phone, e-mail, GSTIN or name) for the Merge tool
route('get', '/commerce/customers/duplicates', 'customers:edit', async (req) => {
  const gScope = godowns.viewScope(req); // both customers of a pair in the godowns in view
  const [rows] = await db.query(`SELECT a.customer_id AS a_id, a.customer_no AS a_no, a.name AS a_name, b.customer_id AS b_id, b.customer_no AS b_no, b.name AS b_name,
      CONCAT_WS(', ', IF(a.phone_digits = b.phone_digits, 'phone', NULL), IF(a.email IS NOT NULL AND a.email = b.email, 'e-mail', NULL),
        IF(LOWER(a.name) = LOWER(b.name), 'name', NULL),
        IF(EXISTS (SELECT 1 FROM customer_addresses x JOIN customer_addresses y ON y.gstin = x.gstin WHERE x.customer_id = a.customer_id AND y.customer_id = b.customer_id AND x.gstin IS NOT NULL), 'GSTIN', NULL)) AS why
      FROM customers a JOIN customers b ON b.customer_id > a.customer_id AND a.merged_into IS NULL AND b.merged_into IS NULL
        AND ${inScope('a.godown_id', gScope)} AND ${inScope('b.godown_id', gScope)}
      WHERE a.phone_digits = b.phone_digits OR (a.email IS NOT NULL AND a.email = b.email) OR LOWER(a.name) = LOWER(b.name)
         OR EXISTS (SELECT 1 FROM customer_addresses x JOIN customer_addresses y ON y.gstin = x.gstin WHERE x.customer_id = a.customer_id AND y.customer_id = b.customer_id AND x.gstin IS NOT NULL)
      ORDER BY a.customer_no LIMIT 50`);
  return rows;
});
route('post', '/commerce/customers/merge', 'customers:edit', async (req) => {
  await seeCustomer(req, Number(req.body.keep_id));
  await seeCustomer(req, Number(req.body.merge_id));
  try { return await tx((q) => customers.requestMerge(q, Number(req.body.keep_id), Number(req.body.merge_id), req.body.reason, by(req))); } catch (e) { throw asCustomer(e); }
}, { status: 201 });

// My follow-ups (?all=1: everyone's, for a role with edit on Customers); overdue ones first
route('get', '/commerce/follow-ups', 'customers:view', async (req) => {
  const all = req.query.all === '1' && canDo(req, 'customers', 'edit');
  const own = await ownOnly(req);
  const [rows] = await db.query(`SELECT f.follow_up_id, f.customer_id, f.assignee, DATE_FORMAT(f.due_on, '%Y-%m-%d') AS due_on, f.note, f.status, f.snoozes, f.created_by, f.created_at,
      c.customer_no, c.name AS customer, c.phone, f.due_on < ${IST_TODAY_DATE} AS overdue, f.due_on = ${IST_TODAY_DATE} AS today
      FROM follow_ups f JOIN customers c ON c.customer_id = f.customer_id
      WHERE f.status = 'open' ${all ? '' : 'AND f.assignee = ?'} ${own ? 'AND c.owner_emp_id = ?' : ''} AND ${inScope('c.godown_id', godowns.viewScope(req))} ORDER BY f.due_on, f.follow_up_id`, [...(all ? [] : [by(req)]), ...(own ? [own] : [])]);
  return { rows: rows.map((r) => ({ ...r, overdue: Number(r.overdue) === 1, today: Number(r.today) === 1 })), all, people: await adminPeople(db) };
});
route('put', '/commerce/follow-ups/:id', 'customers:view', async (req) => {
  const [[f]] = await db.query('SELECT customer_id, assignee FROM follow_ups WHERE follow_up_id = ?', [Number(req.params.id)]);
  if (!f) throw new InputError('No such follow-up', 404);
  if (f.assignee !== by(req) && !canDo(req, 'customers', 'edit')) throw new InputError('Only its assignee (or a role with edit on Customers) can close it', 403);
  await seeCustomer(req, f.customer_id);
  try { return await tx((q) => customers.updateFollowUp(q, Number(req.params.id), req.body || {}, by(req))); } catch (e) { throw asCustomer(e); }
});

route('get', '/commerce/customers/:id', 'customers:view', async (req) => {
  await seeCustomer(req, req.params.id);
  const id = Number(req.params.id);
  const [[c]] = await db.query(`SELECT c.*, ct.label AS type_label, k.customer_no AS merged_into_no FROM customers c JOIN customer_types ct ON ct.type_key = c.type_key
      LEFT JOIN customers k ON k.customer_id = c.merged_into WHERE c.customer_id = ?`, [id]);
  const [orders] = await db.query(`SELECT o.order_no, o.status, o.total, o.amount_due, o.payment_status, o.created_at, o.bill_gstin, o.ship_town, i.invoice_no, DATE_FORMAT(i.due_on, '%Y-%m-%d') AS due_on,
      (i.invoice_id IS NOT NULL AND ${commerce.OVERDUE_SQL}) AS overdue
      FROM orders o LEFT JOIN invoices i ON i.live_order_id = o.order_id WHERE o.customer_id = ? ORDER BY o.order_id DESC`, [id]);
  const [contacts] = await db.query('SELECT contact_id, name, role, phone, email, whatsapp, gets_invoices FROM customer_contacts WHERE customer_id = ? AND is_active = 1 ORDER BY contact_id', [id]);
  const [tags] = await db.query('SELECT tag FROM customer_tags WHERE customer_id = ? ORDER BY tag', [id]);
  const [follow] = await db.query(`SELECT follow_up_id, assignee, DATE_FORMAT(due_on, '%Y-%m-%d') AS due_on, note, status, snoozes, done_at, done_by, done_note,
      due_on < ${IST_TODAY_DATE} AND status = 'open' AS overdue FROM follow_ups WHERE customer_id = ? ORDER BY status = 'done', due_on LIMIT 30`, [id]);
  const [pending] = await db.query("SELECT approval_id, kind, summary FROM approvals WHERE ref_type = 'customer' AND ref_id = ? AND status = 'pending'", [String(id)]);
  const list = await pricing.listOfCustomer(db, id);
  let lead = null;
  if (c.lead_id && canDo(req, 'leads')) {
    [[lead]] = await db.query(`SELECT lead_id, lead_ref, form_type, status, full_name, business_name, business_type, town, phone, email, monthly_quantity, message, staff_notes, source_page, created_at, updated_at
        FROM leads WHERE lead_id = ?`, [c.lead_id]);
    if (lead) lead.products = (await db.query('SELECT product_id FROM lead_products WHERE lead_id = ?', [c.lead_id]).catch(() => [[]]))[0].map((x) => x.product_id);
  }
  const lists = await pricing.lists(db);
  return {
    ...c, phone_digits: undefined, credit_limit: Number(c.credit_limit), status_label: customers.STATUS_ALL[c.status], tags: tags.map((x) => x.tag),
    addresses: await customers.addressesOf(db, id), contacts: contacts.map((x) => ({ ...x, whatsapp: Number(x.whatsapp) === 1, gets_invoices: Number(x.gets_invoices) === 1 })),
    followUps: follow.map((x) => ({ ...x, overdue: Number(x.overdue) === 1 })), orders: orders.map((o) => ({ ...o, overdue: Number(o.overdue) === 1 })),
    outstanding: orders.filter((o) => o.status !== 'cancelled' && Number(o.amount_due) > 0).reduce((a, o) => a + Number(o.amount_due), 0), wallet: await wallet.balance(db, id),
    priceList: list, lists, pending, pendingCredit: pending.find((x) => x.kind === 'credit_raise') || null, lead: lead || null,
    types: await customers.types(db), owners: await adminPeople(db), statuses: customers.STATUS, activityKinds: customers.ACTIVITY, states: GST_STATES, sources: await commerceSettings.orderSources(db),
    areas: (await db.query('SELECT area_id, label FROM delivery_areas WHERE is_active = 1 ORDER BY sort_order, area_id'))[0],
    languages: (await db.query('SELECT lang_code, name_en, is_default FROM languages WHERE is_active = 1 ORDER BY sort_order, lang_code'))[0],
  };
});
route('get', '/commerce/customers/:id/timeline', 'customers:view', async (req) => {
  await seeCustomer(req, req.params.id);
  return customers.timeline(db, Number(req.params.id));
});
route('get', '/commerce/customers/:id/statement', 'customers:view', async (req) => {
  await seeCustomer(req, req.params.id);
  const from = pricing.isDate(String(req.query.from || '')) ? String(req.query.from) : null;
  const to = pricing.isDate(String(req.query.to || '')) ? String(req.query.to) : null;
  const [[c]] = await db.query('SELECT customer_id, customer_no, name, business_name, phone, credit_days, credit_limit FROM customers WHERE customer_id = ?', [Number(req.params.id)]);
  const addr = (await customers.addressesOf(db, c.customer_id)).find((a) => a.kind === 'billing' && a.is_default) || null;
  const cs = await commerceSettings.read(db);
  return { customer: { ...c, credit_limit: Number(c.credit_limit) }, bill: addr, from, to, seller: { name: cs.invoice_seller_name, address: cs.invoice_seller_address }, ...(await customers.statement(db, c.customer_id, { from, to })) };
});

route('get', '/commerce/customers/:id/statement.pdf', 'customers:view', async (req, res) => {
  await seeCustomer(req, req.params.id);
  const from = pricing.isDate(String(req.query.from || '')) ? String(req.query.from) : null;
  const to = pricing.isDate(String(req.query.to || '')) ? String(req.query.to) : null;
  sendPdf(res, await docPdf.statementPdf(db, Number(req.params.id), { from, to }));
});

// changes (each audited in customers.js)
const custTx = (fn) => async (req) => {
  await seeCustomer(req, req.params.id);
  try { return await tx((q) => fn(q, req)); } catch (e) { throw asCustomer(e); }
};
route('put', '/commerce/customers/:id', 'customers:edit', custTx(async (q, req) => {
  const own = await ownOnly(req);
  const body = { ...(req.body || {}) };
  if (own) delete body.owner_emp_id; // a limited user cannot give the customer away
  if (body.godown_id !== undefined && body.godown_id !== null && body.godown_id !== '') body.godown_id = await godowns.resolve(q, req, body.godown_id); // moved only to a godown they work at
  const r = await customers.updateCore(q, Number(req.params.id), body, by(req), req.admin);
  if (Array.isArray(body.tags)) await customers.setTags(q, Number(req.params.id), body.tags, by(req));
  return r;
}));
route('put', '/commerce/customers/:id/status', 'customers:edit', custTx((q, req) => customers.setStatus(q, Number(req.params.id), req.body.status, req.body.reason, by(req), req.admin)));
route('put', '/commerce/customers/:id/price-list', 'customers:edit', custTx((q, req) => customers.requestPriceList(q, Number(req.params.id), req.body.price_list || null, by(req))));
route('post', '/commerce/customers/:id/addresses', 'customers:edit', custTx((q, req) => customers.saveAddress(q, Number(req.params.id), null, req.body || {}, by(req))), { status: 201 });
route('put', '/commerce/customers/:id/addresses/:aid', 'customers:edit', custTx((q, req) => customers.saveAddress(q, Number(req.params.id), Number(req.params.aid), req.body || {}, by(req))));
route('post', '/commerce/customers/:id/contacts', 'customers:edit', custTx((q, req) => customers.saveContact(q, Number(req.params.id), null, req.body || {}, by(req))), { status: 201 });
route('put', '/commerce/customers/:id/contacts/:cid', 'customers:edit', custTx((q, req) => customers.saveContact(q, Number(req.params.id), Number(req.params.cid), req.body || {}, by(req))));
route('post', '/commerce/customers/:id/activity', 'customers:edit', custTx((q, req) => customers.addActivity(q, Number(req.params.id), req.body || {}, by(req))), { status: 201 });
route('post', '/commerce/customers/:id/follow-ups', 'customers:edit', custTx((q, req) => customers.addFollowUp(q, Number(req.params.id), req.body || {}, by(req))), { status: 201 });

// Credit terms of a customer: days apply at once; a higher limit waits for approval (Commerce setting), a lower one
// applies at once. Audited.
async function applyCredit(q, customerId, days, limit, empId) {
  const [[before]] = await q.query('SELECT customer_no, credit_days, credit_limit FROM customers WHERE customer_id = ? FOR UPDATE', [customerId]);
  await q.query('UPDATE customers SET credit_days = ?, credit_limit = ?, updated_by = ?, updated_at = UTC_TIMESTAMP() WHERE customer_id = ?', [days, limit, empId, customerId]);
  await audit(q, { empId, action: 'credit_change', entity: 'customer', entityId: before.customer_no, before: { credit_days: before.credit_days, credit_limit: Number(before.credit_limit) }, after: { credit_days: days, credit_limit: limit } });
}
approvals.onApproved('credit_raise', async (q, p, empId) => { await applyCredit(q, p.customer_id, p.credit_days, p.credit_limit, empId); });
route('put', '/commerce/customers/:id/credit', 'customers:edit', async (req) => {
  await seeCustomer(req, req.params.id);
  const days = Number(req.body.credit_days);
  const limit = Number(req.body.credit_limit);
  if (!Number.isInteger(days) || days < 0 || days > 365) throw new InputError('Credit days: 0 to 365');
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(String(req.body.credit_limit ?? '').trim())) throw new InputError('Credit limit: Rs, 0 or more');
  return tx(async (q) => {
    const [[c]] = await q.query('SELECT customer_id, customer_no, name, godown_id, credit_days, credit_limit FROM customers WHERE customer_id = ? FOR UPDATE', [Number(req.params.id)]);
    if (limit > Number(c.credit_limit) && await approvals.needed(q, 'credit_raise', { amount: limit, target: `cust:${c.customer_id}` })) {
      const [[had]] = await q.query("SELECT approval_id FROM approvals WHERE kind = 'credit_raise' AND ref_type = 'customer' AND ref_id = ? AND status = 'pending'", [String(c.customer_id)]);
      if (had) throw new InputError(`A credit change for ${c.name} already waits for approval (#${had.approval_id})`, 409);
      const id = await approvals.request(q, { kind: 'credit_raise', godownId: c.godown_id, target: `cust:${c.customer_id}`, refType: 'customer', refId: String(c.customer_id),
        summary: `${c.customer_no} ${c.name}: credit limit Rs ${Number(c.credit_limit)} -> Rs ${limit}, ${c.credit_days} -> ${days} days`, amount: limit,
        payload: { customer_id: c.customer_id, credit_days: days, credit_limit: limit } }, by(req));
      return { pending: true, approval_id: id };
    }
    await applyCredit(q, c.customer_id, days, limit, by(req));
    return { pending: false, credit_days: days, credit_limit: limit };
  });
});

// A lead becomes a customer (once): name, phone, e-mail, town, its contact person, billing and shipping address.
route('post', '/commerce/customers/from-lead/:leadId', 'customers:create', async (req) => {
  const own = await ownOnly(req);
  try {
    return await tx(async (q) => customers.fromLead(q, Number(req.params.leadId), { ...(req.body || {}), owner_emp_id: own || (req.body || {}).owner_emp_id,
      godown_id: await godowns.resolve(q, req, (req.body || {}).godown_id), admin: req.admin }, by(req)));
  } catch (e) { throw asCustomer(e); }
});

// ---------------------------------------------------------------------------------------------
// Promotions and the wallet (docs/COMMERCE-SPEC.md 3, 4.5; logic in promotions.js and wallet.js). Section "promotions":
// view = coupons, offers, cashback rules, coupon usage; create = new coupon / offer / rule, manual wallet credit or
// debit (through approval: setting); edit = change, switch on / off, Run now (expiry and due cashback). Applying a coupon
// on an order needs only Orders (Sales). Every change is audited.
// ---------------------------------------------------------------------------------------------
const promotions = require('./promotions');
const wallet = require('./wallet');
const IST_TODAY_DATE = "DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30'))";
const asPromo = (e) => (e instanceof promotions.PromoError ? new InputError(e.message, e.status) : e);
const dateOrNull = (v, label) => { if (v === '' || v === null || v === undefined) return null; const d = String(v); if (!pricing.isDate(d)) throw new InputError(`${label}: a date`); return d; };
const intOrNull = (v, label) => { if (v === '' || v === null || v === undefined) return null; const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 1000000) throw new InputError(`${label}: a whole number from 1, or empty`); return n; };
const moneyOf = (v, label, { allowNull = false, min = 0 } = {}) => {
  if ((v === '' || v === null || v === undefined) && allowNull) return null;
  const t = String(v ?? '').trim() || '0';
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(t) || Number(t) < min) throw new InputError(`${label}: an amount like 500 or 499.50`);
  return Number(t);
};
async function promoLists(q, req = null) { // req: the customers of the godowns in view only
  const [types] = await q.query('SELECT type_key, label FROM customer_types ORDER BY sort_order, label');
  const [cats] = await q.query("SELECT DISTINCT category_key FROM products WHERE category_key IS NOT NULL AND category_key <> '' ORDER BY category_key");
  const [skus] = await q.query(`SELECT s.sku_code, ${SKU_NAME} AS name, s.size_label FROM skus s ${SKU_JOIN} WHERE s.is_active = 1 ORDER BY s.sku_code`);
  const gw = req ? godowns.where('c.godown_id', godowns.viewScope(req)) : ['1 = 1', []];
  const [custs] = await q.query(`SELECT c.customer_id, c.name, ct.label AS ctype FROM customers c JOIN customer_types ct ON ct.type_key = c.type_key WHERE c.merged_into IS NULL AND ${gw[0]} ORDER BY c.name`, gw[1]);
  return { types, categories: cats.map((c) => c.category_key), skus, customers: custs };
}
const fixedDates = (from, to) => { if (from && to && to < from) throw new InputError('Valid to: on or after Valid from'); };

route('get', '/commerce/promotions', 'promotions:view', async (req) => {
  const [coupons] = await db.query(`SELECT c.code, c.description, c.kind, c.value, c.min_order, c.max_discount, DATE_FORMAT(c.valid_from, '%Y-%m-%d') AS valid_from,
      DATE_FORMAT(c.valid_to, '%Y-%m-%d') AS valid_to, c.total_limit, c.per_customer_limit, c.is_active, c.status, c.rej_note, c.stopped_at, c.created_by, c.updated_by,
      (SELECT COUNT(*) FROM coupon_redemptions r WHERE r.code = c.code AND r.status = 'active') AS uses,
      (SELECT COALESCE(SUM(r.amount), 0) FROM coupon_redemptions r WHERE r.code = c.code AND r.status = 'active') AS given
      FROM coupons c ORDER BY c.is_active DESC, c.code`);
  const [scope] = await db.query('SELECT code, scope, type_key, customer_id, sku_code, category_key FROM coupon_scope ORDER BY id');
  const [offers] = await db.query(`SELECT offer_id, name, kind, sku_code, category_key, min_qty, min_unit, pct, buy_qty, get_qty, get_sku_code, DATE_FORMAT(valid_from, '%Y-%m-%d') AS valid_from,
      DATE_FORMAT(valid_to, '%Y-%m-%d') AS valid_to, is_active, status, with_coupon, budget, rej_note, stopped_at, created_by, updated_by,
      (SELECT COUNT(DISTINCT i.order_id) FROM order_items i JOIN orders o ON o.order_id = i.order_id WHERE i.offer_id = offers.offer_id AND o.status <> 'cancelled') AS orders,
      (SELECT COALESCE(SUM(IF(i.is_free = 1, i.qty, 0)), 0) FROM order_items i JOIN orders x ON x.order_id = i.order_id WHERE i.offer_id = offers.offer_id AND x.status NOT IN ('cancelled', 'draft')) AS free_packs,
      ${promotions.GIVEN_SQL.split('o.offer_id').join('offers.offer_id')} AS given
      FROM offers ORDER BY is_active DESC, offer_id`);
  const [ocusts] = await db.query('SELECT u.offer_id, u.customer_id, c.name FROM offer_customers u JOIN customers c ON c.customer_id = u.customer_id');
  const [waits] = await db.query("SELECT approval_id, kind, ref_type, ref_id, summary FROM approvals WHERE status = 'pending' AND kind IN ('promo_new', 'promo_below_cost', 'cashback_rule')");
  const waitOf = (t, k) => waits.filter((w) => w.ref_type === t && w.ref_id === String(k)).map((w) => ({ approval_id: w.approval_id, label: approvals.KINDS[w.kind].label, summary: req.admin.seesCost ? w.summary : w.summary.replace(/ against cost Rs [0-9.,]+/g, ' against cost (hidden)') }));
  const [otypes] = await db.query('SELECT offer_id, type_key FROM offer_customer_types');
  const [rules] = await db.query(`SELECT rule_id, name, type_key, pct, min_order, max_per_order, DATE_FORMAT(valid_from, '%Y-%m-%d') AS valid_from, DATE_FORMAT(valid_to, '%Y-%m-%d') AS valid_to,
      is_active, status, rej_note, stopped_at, created_by, updated_by FROM cashback_rules ORDER BY is_active DESC, rule_id`);
  const cs = await commerceSettings.read(db);
  const num = (x) => (x === null ? null : Number(x));
  return {
    coupons: coupons.map((c) => ({ ...c, value: Number(c.value), min_order: Number(c.min_order), max_discount: num(c.max_discount), uses: Number(c.uses), given: Number(c.given), is_active: Number(c.is_active) === 1,
      shown: promotions.shownStatus(c), waiting: waitOf('coupon', c.code),
      types: scope.filter((x) => x.code === c.code && x.scope === 'type').map((x) => x.type_key), customers: scope.filter((x) => x.code === c.code && x.scope === 'customer').map((x) => x.customer_id),
      include: scope.filter((x) => x.code === c.code && x.scope === 'include').map((x) => x.sku_code || `cat:${x.category_key}`),
      exclude: scope.filter((x) => x.code === c.code && x.scope === 'exclude').map((x) => x.sku_code || `cat:${x.category_key}`) })),
    offers: offers.map((o) => ({ ...o, pct: Number(o.pct), orders: Number(o.orders), is_active: Number(o.is_active) === 1, types: otypes.filter((t) => t.offer_id === o.offer_id).map((t) => t.type_key),
      customers: ocusts.filter((u) => u.offer_id === o.offer_id).map((u) => ({ customer_id: u.customer_id, name: u.name })), shown: promotions.shownStatus(o), waiting: waitOf('offer', o.offer_id),
      budget: num(o.budget), given: Number(o.given), free_packs: Number(o.free_packs), with_coupon: o.with_coupon === null ? null : Number(o.with_coupon) === 1,
      text: o.kind === 'slab' ? promotions.slabText(o) : promotions.bxgyText(o) })),
    rules: rules.map((r) => ({ ...r, pct: Number(r.pct), min_order: Number(r.min_order), max_per_order: num(r.max_per_order), is_active: Number(r.is_active) === 1, shown: promotions.shownStatus(r), waiting: waitOf('rule', r.rule_id) })),
    statusLabels: promotions.STATUS_LABEL, can: { create: canDo(req, 'promotions', 'create'), edit: canDo(req, 'promotions', 'edit') },
    kinds: promotions.KINDS, offerKinds: promotions.OFFER_KINDS, ...(await promoLists(db, req)),
    settings: { wallet_on: cs.wallet_enabled !== false, offers_with_coupon: Boolean(cs.offers_with_coupon), cashback_credit_at: cs.cashback_credit_at, return_window_days: Number(cs.return_window_days), wallet_max_use_pct: Number(cs.wallet_max_use_pct),
      expiry: { cashback: Number(cs.wallet_expiry_cashback_days), manual: Number(cs.wallet_expiry_manual_days), refund: Number(cs.wallet_expiry_refund_days) }, gst: cs.cashback_gst_treatment,
      discount_limit: cs.approve_discount_on ? Number(cs.approve_discount_pct_above) : null, manual_wallet_approval: Boolean(cs.approve_goodwill_credit) },
  };
});

/** a coupon from the form, checked -> { values, scope: [{ scope, type_key, customer_id, sku_code, category_key }] } */
async function couponValues(q, b, code) {
  if (!/^[A-Z0-9]{3,20}$/.test(code)) throw new InputError('Code: 3 to 20 letters or digits');
  if (!promotions.KINDS[b.kind]) throw new InputError('Type: percent, fixed amount or free delivery');
  const value = b.kind === 'free_delivery' ? 0 : moneyOf(b.value, b.kind === 'percent' ? 'Percent' : 'Amount', { min: 0.01 });
  if (b.kind === 'percent' && value > 90) throw new InputError('Percent: 1 to 90');
  const v = { description: String(b.description || '').trim().slice(0, 200) || null, kind: b.kind, value, min_order: moneyOf(b.min_order, 'Minimum order'),
    max_discount: b.kind === 'percent' ? moneyOf(b.max_discount, 'Maximum discount', { allowNull: true, min: 0.01 }) : null,
    valid_from: dateOrNull(b.valid_from, 'Valid from'), valid_to: dateOrNull(b.valid_to, 'Valid to'), total_limit: intOrNull(b.total_limit, 'Uses in all'),
    per_customer_limit: intOrNull(b.per_customer_limit, 'Uses per customer'), is_active: b.is_active === false || b.is_active === 0 ? 0 : 1 };
  fixedDates(v.valid_from, v.valid_to);
  const lists = await promoLists(q);
  const scope = [];
  for (const t of Array.isArray(b.types) ? b.types : []) { if (!lists.types.some((x) => x.type_key === t)) throw new InputError(`Unknown customer type ${t}`); scope.push({ scope: 'type', type_key: t }); }
  for (const c of Array.isArray(b.customers) ? b.customers : []) { if (!lists.customers.some((x) => x.customer_id === Number(c))) throw new InputError('Unknown customer'); scope.push({ scope: 'customer', customer_id: Number(c) }); }
  for (const which of ['include', 'exclude']) {
    for (const raw of Array.isArray(b[which]) ? b[which] : []) {
      const x = String(raw).trim();
      if (x.startsWith('cat:')) { if (!lists.categories.includes(x.slice(4))) throw new InputError(`Unknown category ${x.slice(4)}`); scope.push({ scope: which, category_key: x.slice(4) }); }
      else { const sku = x.toUpperCase(); if (!lists.skus.some((k) => k.sku_code === sku)) throw new InputError(`Unknown SKU ${sku}`); scope.push({ scope: which, sku_code: sku }); }
    }
  }
  if (v.kind === 'free_delivery' && scope.some((x) => x.scope === 'include' || x.scope === 'exclude')) throw new InputError('Free delivery covers the order: no SKUs to include or exclude');
  return { values: v, scope };
}
async function saveScope(q, code, scope) {
  await q.query('DELETE FROM coupon_scope WHERE code = ?', [code]);
  for (const x of scope) {
    await q.query('INSERT INTO coupon_scope (code, scope, type_key, customer_id, sku_code, category_key) VALUES (?, ?, ?, ?, ?, ?)', [code, x.scope, x.type_key || null, x.customer_id || null, x.sku_code || null, x.category_key || null]);
  }
}
const COUPON_COLS = ['description', 'kind', 'value', 'min_order', 'max_discount', 'valid_from', 'valid_to', 'total_limit', 'per_customer_limit', 'is_active'];
route('post', '/commerce/coupons', 'promotions:create', async (req) => tx(async (q) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const { values: v, scope } = await couponValues(q, req.body, code);
  const [[had]] = await q.query('SELECT code FROM coupons WHERE code = ?', [code]);
  if (had) throw new InputError(`Coupon ${code} exists already`, 409);
  await q.query(`INSERT INTO coupons (code, ${COUPON_COLS.join(', ')}, status, created_by) VALUES (?, ${COUPON_COLS.map(() => '?').join(', ')}, 'draft', ?)`, [code, ...COUPON_COLS.map((k) => v[k]), by(req)]);
  await saveScope(q, code, scope);
  await audit(q, { empId: by(req), action: 'create', entity: 'coupon', entityId: code, after: { ...v, scope } });
  // phase 22: sent at once unless kept as a draft; a coupon goes live only once signed (rule "New offer or coupon goes live")
  const sent = req.body.draft ? { status: 'draft', message: 'Saved as a draft.' } : await promotions.sendLive(q, 'coupon', code, by(req), godowns.picked(req) || 1);
  return { code, ...sent };
}), { status: 201 });
route('put', '/commerce/coupons/:code', 'promotions:edit', async (req) => tx(async (q) => {
  const code = String(req.params.code).toUpperCase();
  const [[before]] = await q.query(`SELECT ${COUPON_COLS.join(', ')}, status FROM coupons WHERE code = ? FOR UPDATE`, [code]);
  if (!before) throw new InputError('No such coupon', 404);
  if (before.status === 'waiting') throw new InputError(`${code} waits for approval: decide it first, or stop it`, 409);
  const { values: v, scope } = await couponValues(q, req.body, code);
  const [oldScope] = await q.query('SELECT scope, type_key, customer_id FROM coupon_scope WHERE code = ? AND scope IN (?, ?)', [code, 'type', 'customer']);
  const widerWho = oldScope.length > 0 && scope.filter((x) => x.scope === 'type' || x.scope === 'customer').some((x) => !oldScope.some((y) => y.scope === x.scope && (y.type_key || null) === (x.type_key || null) && Number(y.customer_id || 0) === Number(x.customer_id || 0)));
  await q.query(`UPDATE coupons SET ${COUPON_COLS.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = UTC_TIMESTAMP() WHERE code = ?`, [...COUPON_COLS.map((k) => v[k]), by(req), code]);
  await saveScope(q, code, scope);
  await audit(q, { empId: by(req), action: 'update', entity: 'coupon', entityId: code, before, after: { ...v, scope } });
  // phase 22: a live coupon changed to give more is signed again; a draft is sent when asked
  if (before.status === 'live' && promotions.givesMore('coupon', before, { ...v, wider_who: widerWho })) return { code, ...(await promotions.sendLive(q, 'coupon', code, by(req), godowns.picked(req) || 1)) };
  if (['draft', 'rejected'].includes(before.status) && req.body.send) return { code, ...(await promotions.sendLive(q, 'coupon', code, by(req), godowns.picked(req) || 1)) };
  return { code, status: before.status, message: 'Saved.' };
}));
route('get', '/commerce/coupons/:code/usage', 'promotions:view', async (req) => {
  const [rows] = await db.query(`SELECT r.id, r.amount, r.status, r.created_at, r.released_at, o.order_no, o.status AS order_status, o.total, c.name AS customer, ct.label AS ctype
      FROM coupon_redemptions r JOIN orders o ON o.order_id = r.order_id JOIN customers c ON c.customer_id = r.customer_id JOIN customer_types ct ON ct.type_key = c.type_key
      WHERE r.code = ? AND ${inScope('o.godown_id', godowns.viewScope(req))} ORDER BY r.id DESC`, [String(req.params.code).toUpperCase()]);
  return rows.map((r) => ({ ...r, amount: Number(r.amount), total: Number(r.total) }));
});

const OFFER_COLS = ['name', 'kind', 'sku_code', 'category_key', 'min_qty', 'min_unit', 'pct', 'buy_qty', 'get_qty', 'get_sku_code', 'valid_from', 'valid_to', 'is_active', 'with_coupon', 'budget'];
async function offerValues(q, b) {
  const lists = await promoLists(q);
  const name = String(b.name || '').trim().slice(0, 120);
  if (!name) throw new InputError('Name the offer (it shows on the order line)');
  if (!promotions.OFFER_KINDS[b.kind]) throw new InputError('Type: quantity slab or buy X get Y free');
  const target = String(b.target || '').trim();
  let sku = null; let cat = null;
  if (target.startsWith('cat:')) { cat = target.slice(4); if (!lists.categories.includes(cat)) throw new InputError('Choose the SKU or category'); }
  else { sku = target.toUpperCase(); if (!lists.skus.some((k) => k.sku_code === sku)) throw new InputError('Choose the SKU or category'); }
  const v = { name, kind: b.kind, sku_code: sku, category_key: cat, min_qty: 1, min_unit: b.min_unit === 'carton' ? 'carton' : 'pack', pct: 0, buy_qty: 0, get_qty: 0, get_sku_code: null,
    valid_from: dateOrNull(b.valid_from, 'Valid from'), valid_to: dateOrNull(b.valid_to, 'Valid to'), is_active: b.is_active === false || b.is_active === 0 ? 0 : 1,
    with_coupon: b.with_coupon === true || b.with_coupon === 1 || b.with_coupon === '1' ? 1 : b.with_coupon === false || b.with_coupon === 0 || b.with_coupon === '0' ? 0 : null,
    budget: moneyOf(b.budget, 'Budget', { allowNull: true, min: 1 }) };
  fixedDates(v.valid_from, v.valid_to);
  if (v.kind === 'slab') {
    v.min_qty = intOrNull(b.min_qty, 'From (quantity)') || 0;
    if (!v.min_qty) throw new InputError('From (quantity): a whole number from 1');
    v.pct = moneyOf(b.pct, 'Percent off', { min: 0.01 });
    if (v.pct > 90) throw new InputError('Percent off: up to 90');
  } else {
    v.buy_qty = intOrNull(b.buy_qty, 'Buy (packs)') || 0; v.get_qty = intOrNull(b.get_qty, 'Get free (packs)') || 0;
    if (!v.buy_qty || !v.get_qty) throw new InputError('Buy and Get free: whole numbers from 1');
    const g = String(b.get_sku_code || '').trim().toUpperCase();
    if (g) { if (!lists.skus.some((k) => k.sku_code === g)) throw new InputError(`Unknown free SKU ${g}`); v.get_sku_code = g; }
    if (!g && cat) throw new InputError('On a category, name the free SKU');
  }
  const types = (Array.isArray(b.types) ? b.types : []).filter((t) => lists.types.some((x) => x.type_key === t));
  const customers = [...new Set((Array.isArray(b.customers) ? b.customers : []).map(Number).filter((c) => lists.customers.some((x) => x.customer_id === c)))]; // phase 22: named customers too
  return { values: v, types, customers };
}
async function saveOfferTypes(q, id, types, customers = []) {
  await q.query('DELETE FROM offer_customer_types WHERE offer_id = ?', [id]);
  for (const t of types) await q.query('INSERT INTO offer_customer_types (offer_id, type_key) VALUES (?, ?)', [id, t]);
  await q.query('DELETE FROM offer_customers WHERE offer_id = ?', [id]);
  for (const c of customers) await q.query('INSERT INTO offer_customers (offer_id, customer_id) VALUES (?, ?)', [id, c]);
}
route('post', '/commerce/offers', 'promotions:create', async (req) => tx(async (q) => {
  const { values: v, types, customers } = await offerValues(q, req.body);
  const [ins] = await q.query(`INSERT INTO offers (${OFFER_COLS.join(', ')}, status, created_by) VALUES (${OFFER_COLS.map(() => '?').join(', ')}, 'draft', ?)`, [...OFFER_COLS.map((k) => v[k]), by(req)]);
  await saveOfferTypes(q, ins.insertId, types, customers);
  await audit(q, { empId: by(req), action: 'create', entity: 'offer', entityId: String(ins.insertId), after: { ...v, types, customers } });
  // phase 22: sent at once unless kept as a draft; it goes live only once signed (and signed again when it sells below cost)
  const sent = req.body.draft ? { status: 'draft', message: 'Saved as a draft.' } : await promotions.sendLive(q, 'offer', ins.insertId, by(req), godowns.picked(req) || 1);
  return { offer_id: ins.insertId, ...sent };
}), { status: 201 });
route('put', '/commerce/offers/:id', 'promotions:edit', async (req) => tx(async (q) => {
  const id = Number(req.params.id);
  const [[before]] = await q.query(`SELECT ${OFFER_COLS.join(', ')}, status FROM offers WHERE offer_id = ? FOR UPDATE`, [id]);
  if (!before) throw new InputError('No such offer', 404);
  if (before.status === 'waiting') throw new InputError(`Offer ${id} waits for approval: decide it first, or stop it`, 409);
  const { values: v, types, customers } = await offerValues(q, req.body);
  const [oldT] = await q.query('SELECT type_key FROM offer_customer_types WHERE offer_id = ?', [id]);
  const [oldC] = await q.query('SELECT customer_id FROM offer_customers WHERE offer_id = ?', [id]);
  const wasAll = !oldT.length && !oldC.length;
  const widerWho = !wasAll && ((!types.length && !customers.length) || types.some((t) => !oldT.some((x) => x.type_key === t)) || customers.some((c) => !oldC.some((x) => x.customer_id === c)));
  await q.query(`UPDATE offers SET ${OFFER_COLS.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = UTC_TIMESTAMP() WHERE offer_id = ?`, [...OFFER_COLS.map((k) => v[k]), by(req), id]);
  await saveOfferTypes(q, id, types, customers);
  await audit(q, { empId: by(req), action: 'update', entity: 'offer', entityId: String(id), before, after: { ...v, types, customers } });
  // phase 22: a live offer changed to give more is signed again (it stops applying until then); a draft is sent when asked
  if (before.status === 'live' && promotions.givesMore('offer', before, { ...v, wider_who: widerWho })) return { offer_id: id, ...(await promotions.sendLive(q, 'offer', id, by(req), godowns.picked(req) || 1)) };
  if (['draft', 'rejected'].includes(before.status) && req.body.send) return { offer_id: id, ...(await promotions.sendLive(q, 'offer', id, by(req), godowns.picked(req) || 1)) };
  return { offer_id: id, status: before.status, message: 'Saved.' };
}));

const RULE_COLS = ['name', 'type_key', 'pct', 'min_order', 'max_per_order', 'valid_from', 'valid_to', 'is_active'];
async function ruleValues(q, b) {
  const name = String(b.name || '').trim().slice(0, 120);
  if (!name) throw new InputError('Name the rule');
  const typeKey = b.type_key ? String(b.type_key) : null;
  if (typeKey && !(await promoLists(q)).types.some((x) => x.type_key === typeKey)) throw new InputError('Unknown customer type');
  const v = { name, type_key: typeKey, pct: moneyOf(b.pct, 'Cashback %', { min: 0.01 }), min_order: moneyOf(b.min_order, 'Minimum order'),
    max_per_order: moneyOf(b.max_per_order, 'Maximum per order', { allowNull: true, min: 0.01 }), valid_from: dateOrNull(b.valid_from, 'Valid from'), valid_to: dateOrNull(b.valid_to, 'Valid to'),
    is_active: b.is_active === false || b.is_active === 0 ? 0 : 1 };
  if (v.pct > 50) throw new InputError('Cashback %: up to 50');
  fixedDates(v.valid_from, v.valid_to);
  return v;
}
route('post', '/commerce/cashback-rules', 'promotions:create', async (req) => tx(async (q) => {
  const v = await ruleValues(q, req.body);
  const [ins] = await q.query(`INSERT INTO cashback_rules (${RULE_COLS.join(', ')}, status, created_by) VALUES (${RULE_COLS.map(() => '?').join(', ')}, 'draft', ?)`, [...RULE_COLS.map((k) => v[k]), by(req)]);
  await audit(q, { empId: by(req), action: 'create', entity: 'cashback_rule', entityId: String(ins.insertId), after: v });
  // phase 22: a new rule goes live only once signed (rule "New cashback rule goes live")
  const sent = req.body.draft ? { status: 'draft', message: 'Saved as a draft.' } : await promotions.sendLive(q, 'rule', ins.insertId, by(req), godowns.picked(req) || 1);
  return { rule_id: ins.insertId, ...sent };
}), { status: 201 });
route('put', '/commerce/cashback-rules/:id', 'promotions:edit', async (req) => tx(async (q) => {
  const id = Number(req.params.id);
  const [[before]] = await q.query(`SELECT ${RULE_COLS.join(', ')}, status FROM cashback_rules WHERE rule_id = ? FOR UPDATE`, [id]);
  if (!before) throw new InputError('No such rule', 404);
  if (before.status === 'waiting') throw new InputError(`Rule ${id} waits for approval: decide it first, or stop it`, 409);
  const v = await ruleValues(q, req.body);
  await q.query(`UPDATE cashback_rules SET ${RULE_COLS.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = UTC_TIMESTAMP() WHERE rule_id = ?`, [...RULE_COLS.map((k) => v[k]), by(req), id]);
  await audit(q, { empId: by(req), action: 'update', entity: 'cashback_rule', entityId: String(id), before, after: v });
  // phase 22: a loosened live rule (more %, lower minimum, higher cap, longer, wider) is signed again
  if (before.status === 'live' && promotions.givesMore('rule', before, v)) return { rule_id: id, ...(await promotions.sendLive(q, 'rule', id, by(req), godowns.picked(req) || 1)) };
  if (['draft', 'rejected'].includes(before.status) && req.body.send) return { rule_id: id, ...(await promotions.sendLive(q, 'rule', id, by(req), godowns.picked(req) || 1)) };
  return { rule_id: id, status: before.status, message: 'Saved.' };
}));
// phase 22: send a draft for approval, or stop one (orders already made keep it)
for (const [path, ent, key] of [['/commerce/offers/:id', 'offer', (r) => Number(r.params.id)], ['/commerce/coupons/:id', 'coupon', (r) => String(r.params.id).toUpperCase()], ['/commerce/cashback-rules/:id', 'rule', (r) => Number(r.params.id)]]) {
  route('post', `${path}/send`, 'promotions:create', async (req) => tx((q) => promotions.sendLive(q, ent, key(req), by(req), godowns.picked(req) || 1).catch((e) => { if (e instanceof promotions.PromoError) throw new InputError(e.message, e.status); throw e; })));
  route('post', `${path}/stop`, 'promotions:edit', async (req) => tx((q) => promotions.stop(q, ent, key(req), by(req)).catch((e) => { if (e instanceof promotions.PromoError) throw new InputError(e.message, e.status); throw e; })));
}
// the hourly job now: wallet expiry and cashback whose return window has passed
route('post', '/commerce/promotions/run-jobs', 'promotions:edit', async (req) => {
  const r = await tx((q) => promotions.runJobs(q, by(req)));
  await audit(null, { empId: by(req), action: 'run_jobs', entity: 'promotions', after: { expired: r.expired.length, cashback: r.cashback } });
  return r;
});

// Wallet: the statement (Customers or Promotions view); manual credit / debit (Promotions create; approval: setting)
route('get', '/commerce/customers/:id/wallet', 'any', async (req) => {
  if (!await commerceOn()) throw new InputError('Commerce is switched off (Settings > Commerce settings)', 404);
  if (!canDo(req, 'customers') && !canDo(req, 'promotions')) throw new InputError('The wallet needs "view" on Customers or Promotions', 403);
  await seeCustomer(req, req.params.id);
  const [[c]] = await db.query(`SELECT c.customer_id, c.customer_no, c.name, c.business_name, c.phone, ct.label AS ctype, a.town, a.address FROM customers c JOIN customer_types ct ON ct.type_key = c.type_key
      LEFT JOIN customer_addresses a ON a.customer_id = c.customer_id AND a.kind = 'billing' AND a.is_default = 1 AND a.is_active = 1 WHERE c.customer_id = ?`, [Number(req.params.id)]);
  const [pending] = await db.query("SELECT approval_id, kind, summary, requested_by, requested_at FROM approvals WHERE kind IN ('goodwill_credit', 'wallet_debit') AND ref_type = 'customer' AND ref_id = ? AND status = 'pending'", [String(c.customer_id)]);
  const cs = await commerceSettings.read(db);
  return { customer: c, ...(await wallet.statement(db, c.customer_id)), usable: (await wallet.plan(db, c.customer_id, 1e9)).total, pending, sources: wallet.SOURCES,
    canManual: canDo(req, 'promotions', 'create'), approval: Boolean(cs.approve_goodwill_credit), expiryManual: Number(cs.wallet_expiry_manual_days) };
});
route('post', '/commerce/customers/:id/wallet', 'promotions:create', async (req) => {
  try { return await tx((q) => promotions.manualWallet(q, Number(req.params.id), req.body || {}, by(req))); } catch (e) { throw asPromo(e); }
}, { status: 201 });

// Operations dashboard (commerce): today in India time
// Open to every commerce user; each figure only for a role that can view its section (null otherwise).
route('get', '/commerce/ops', 'any', async (req) => {
  if (!await commerceOn()) throw new InputError('Commerce is switched off (Settings > Commerce settings)', 404);
  const can = { orders: canDo(req, 'orders'), pack: canDo(req, 'orders') || canDo(req, 'packing'), dispatch: canDo(req, 'orders') || canDo(req, 'delivery'),
    stock: canDo(req, 'inventory'), returns: canDo(req, 'returns'), wallet: canDo(req, 'customers') };
  const gScope = godowns.viewScope(req); // every figure: the godowns in view
  const oIn = inScope('godown_id', gScope);
  const cIn = `customer_id IN (SELECT sc.customer_id FROM customers sc WHERE ${inScope('sc.godown_id', gScope)})`;
  const [[today]] = await db.query(`SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS value FROM orders WHERE created_at >= ${IST_TODAY_UTC} AND status NOT IN ('cancelled', 'approval') AND ${oIn}`);
  const [[st]] = await db.query(`SELECT SUM(status = 'new') AS to_pack, SUM(status = 'packed') AS to_dispatch FROM orders WHERE ${oIn}`);
  const [[w]] = await db.query(`SELECT COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(CASE WHEN source = 'cashback' THEN amount END), 0) AS cashback,
      COALESCE(SUM(CASE WHEN source = 'refund' THEN amount END), 0) AS refunds FROM wallet_entries WHERE ${cIn}`);
  const low = can.stock ? await stock.reorderList(db, (await stockGodowns(req)).map((g) => g.godown_id)) : [];
  const dc = await delivery.opsCounts(db, gScope);
  const seeInspect = can.returns || canDo(req, 'inventory', 'edit');
  const [[fu]] = await db.query(`SELECT COUNT(*) AS overdue, SUM(assignee = ?) AS mine FROM follow_ups WHERE status = 'open' AND due_on < ${IST_TODAY_DATE} AND ${cIn}`, [by(req)]);
  const seePack = canDo(req, 'packing') || canDo(req, 'orders');
  const seeDeliver = canDo(req, 'delivery') || canDo(req, 'orders');
  const exp = can.stock ? (await stock.batchList(db, gScope)).rows.filter((b) => b.good > 0 && b.state !== 'ok') : [];
  const [next] = await db.query(`SELECT o.order_no, o.created_at, c.name AS customer FROM orders o JOIN customers c ON c.customer_id = o.customer_id WHERE o.status = 'new' AND ${inScope('o.godown_id', gScope)} ORDER BY o.order_id LIMIT 5`);
  return {
    today: can.orders ? { n: Number(today.n), value: Number(today.value) } : null,
    toPack: can.pack ? Number(st.to_pack) || 0 : null, toDispatch: can.dispatch ? Number(st.to_dispatch) || 0 : null,
    returns: seeInspect ? { toCollect: can.returns ? dc.returnsToCollect : null, toInspect: dc.returnsToInspect, toDecide: can.returns ? dc.returnsToDecide : null } : null,
    business: seesCosts(req) ? await reports.business(db, gScope) : null, // the Business view: a role with See cost
    followUps: can.wallet ? { overdue: Number(fu.overdue) || 0, mine: Number(fu.mine) || 0 } : null,
    walletGiven: can.wallet ? { total: Number(w.total), cashback: Number(w.cashback), refunds: Number(w.refunds) } : null, // total = owed to customers now
    lowStock: can.stock ? low.map((r) => ({ godown_code: r.godown_code, sku_code: r.sku_code, name: r.name, available: r.available, reorder_level: r.reorder_level, suggested: r.suggested })) : null,
    expiry: can.stock ? { expired: exp.filter((b) => b.state === 'expired').length, near: exp.filter((b) => b.state === 'near').length } : null,
    nextToPack: can.pack ? next : null,
    packing: seePack ? { toPick: dc.toPick, toPack: dc.toPack } : null,
    delivery: seeDeliver ? { waitingTrip: dc.waitingTrip, waitingOther: dc.waitingOther, outNow: dc.outNow, withCourier: dc.withCourier, failed: dc.failed, codDue: dc.codDue, cashOnTrips: dc.cashOnTrips } : null,
  };
});

// ---------------------------------------------------------------------------------------------
// Prices and tax (phase 15, v23 section 2): price lists, quantity slabs, special prices, HSN and GST rates, the price
// check, the rate card and the price Excel live in prices.js (logic in pricing.js and tax.js). Section "prices".
// ---------------------------------------------------------------------------------------------
require('./prices').register({ route, tx, db, by, InputError, canDo, commerceGate, upload, exportedBy, seesCost: seesCosts });
require('./brand').register({ route, tx, db, by, InputError, upload }); // phase 15: Website > Brand and layout > Logo and brand images
// phase 16: section 3 Suppliers and buying (buying.js rules, buying-routes.js screens) and Money > Payments > Supplier payments
require('./buying-routes').register({ route, tx, db, by, InputError, canDo, commerceGate, seesCost: seesCosts });
require('./supplier-pay').register({ route, tx, db, by, InputError, canDo, commerceGate });
// phase 23: the v23 report pages (reports23.js): Sales and purchases, Stock, Money owed, GST and delivery. Each follows
// the person's godowns (and the godown picked on the page), Own customers only, and See cost (RP1, RP2); CSV with Export.
const reports23 = require('./reports23');
const REP23_NEEDS = { sales: [], stock: ['inventory'], money: ['money'], gst: [] };
async function rep23Ctx(req) {
  const key = req.params.page;
  if (!reports23.PAGES[key]) throw new InputError('No such report', 404);
  if (!canDo(req, 'reports')) throw new InputError('Reports need View on Reports', 403);
  for (const s of REP23_NEEDS[key]) if (!canDo(req, s)) throw new InputError(`This report needs View on ${permissions.SECTIONS.find((x) => x.key === s).label}`, 403);
  const sc = godowns.viewScope(req);
  const g = Number(req.query.godown) || null;
  if (g && sc !== null && !sc.includes(g)) throw new InputError('You do not work at that godown', 403);
  const pick = (k) => (typeof req.query[k] === 'string' ? req.query[k].slice(0, 20) : '');
  return { key, per: pick('per') || 'month', from: pick('from'), to: pick('to'), tab: pick('tab'), godown: g, scope: sc, seesCost: seesCosts(req), ownOnly: Boolean(req.admin.ownOnly), empId: req.admin.emp_id,
    canBuying: canDo(req, 'buying'), canExpenses: canDo(req, 'expenses') };
}
route('get', '/dashboard/home', 'any', async (req) => {
  if (!(await commerceOn())) throw new InputError('Commerce is switched off (Settings > Commerce settings)', 404);
  const ctx = { scope: godowns.viewScope(req), godown: null, seesCost: seesCosts(req), ownOnly: Boolean(req.admin.ownOnly), empId: req.admin.emp_id };
  const out = await reports23.dashboard(db, ctx, { can: (s) => canDo(req, s), approvalsWaiting: await approvals.countDecidable(req.admin) });
  const al = (await alertList(req)).slice(0, 5);
  // v23 dashBiz: the website at a glance (the home page row, business kits, towns, company), for Products or Content
  let site = null;
  if (canDo(req, 'products') || canDo(req, 'content')) {
    const IMG1 = '(SELECT pi.file_name FROM product_images pi WHERE pi.product_id = p.product_id ORDER BY pi.position LIMIT 1)';
    const [loved] = await db.query(`SELECT p.product_id, p.featured_order, COALESCE(t.name, p.product_id) AS name, ${IMG1} AS image FROM products p
        LEFT JOIN product_translations t ON t.product_id = p.product_id AND t.lang_code = 'en' WHERE p.is_featured = 1 AND p.status = 'active' ORDER BY p.featured_order, p.product_id LIMIT 5`);
    const [kits] = await db.query(`SELECT k.kit_key, COALESCE(t.name, k.kit_key) AS name, t.tagline, (SELECT COUNT(*) FROM kit_products x WHERE x.kit_key = k.kit_key) AS parts,
        (SELECT pi.file_name FROM product_images pi WHERE pi.product_id = k.rep_product_id ORDER BY pi.position LIMIT 1) AS image FROM kits k
        LEFT JOIN kit_translations t ON t.kit_key = k.kit_key AND t.lang_code = 'en' WHERE k.is_active = 1 ORDER BY k.sort_order, k.kit_key`);
    for (const k of kits) {
      const [parts] = await db.query('SELECT kp.sku_code, kp.qty, COALESCE((SELECT SUM(m.delta) FROM stock_movements m WHERE m.sku_code = kp.sku_code AND m.stock_kind = \'good\'), 0) AS good FROM kit_parts kp WHERE kp.kit_key = ?', [k.kit_key]);
      k.ready = parts.length ? Math.max(0, Math.floor(Math.min(...parts.map((x) => Number(x.good) / Math.max(1, Number(x.qty)))))) : 0;
      k.parts = Number(k.parts);
    }
    // phase 24: one town list: the map towns are the Delivery areas ticked Show on map
    const [towns] = await db.query("SELECT COALESCE(t.name, w.label) AS name, w.is_base FROM delivery_areas w LEFT JOIN delivery_area_translations t ON t.area_id = w.area_id AND t.lang_code = 'en' WHERE w.show_on_map = 1 ORDER BY w.map_sort, w.area_id");
    const f = await require('./company').facts(db); // eslint-disable-line global-require
    const [gs] = await db.query('SELECT name FROM locations WHERE is_active = 1 ORDER BY sort_order, location_id');
    site = { loved, kits, towns: towns.map((x) => ({ name: x.name, base: Number(x.is_base) === 1 })),
      company: { name: f.name, cin: f.cin, gstin: f.gstin, office: f.address, godowns: gs.map((x) => x.name.replace(/ godown/i, '')).join(', '), phone: f.phone } };
  }
  return { ...out, alerts: al, site, seesCost: ctx.seesCost };
});
route('get', '/reports23/:page', 'any', async (req) => {
  if (!(await commerceOn())) throw new InputError('Commerce is switched off (Settings > Commerce settings)', 404);
  const ctx = await rep23Ctx(req);
  const [gs] = await db.query('SELECT location_id AS godown_id, name FROM locations WHERE is_active = 1 ORDER BY sort_order, location_id');
  const out = await reports23.page(db, ctx.key, ctx);
  return { ...out, godowns: gs.filter((x) => ctx.scope === null || ctx.scope.includes(Number(x.godown_id))), godown: ctx.godown, own: ctx.ownOnly, seesCost: ctx.seesCost, can: { export: canDo(req, 'reports', 'export') } };
});
route('get', '/reports23/:page/export.csv', 'reports:export', async (req, res) => {
  const ctx = await rep23Ctx(req);
  const out = await reports23.page(db, ctx.key, ctx);
  const body = csv.stringify(reports23.csvRows(out));
  const name = `dfresh-${ctx.key}-${out.tab}-${out.from}-to-${out.to}.csv`;
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
  res.send(`\ufeff${body}`);
});
require('./expenses-routes').register({ route, tx, db, by, InputError, canDo, commerceGate, upload }); // phase 23: section 17 Expenses, petty cash, export to the accountant
require('./website-routes').register({ route, tx, db, by, InputError, setUiText, languages: () => entities.languages() }); // phase 24: section 18 Website pages
// phase 17: section 4 Production (production.js rules, production-routes.js screens)
require('./production-routes').register({ route, tx, db, by, InputError, canDo, commerceGate, seesCost: seesCosts });
// phase 18: section 5 Inventory (inventory.js rules, inventory-routes.js screens)
require('./inventory-routes').register({ route, tx, db, by, InputError, canDo, commerceGate, seesCost: seesCosts });
// phase 19: sections 6 and 7 Leads, customers, quotes and orders (sales.js rules, sales-routes.js screens). Back-orders
// are held when stock comes onto Good; held stock of an unpacked order goes back after the switch's hours (every 5 min).
require('./sales-routes').register({ route, tx, db, by, InputError, canDo, commerceGate });
// phase 20: sections 8 and 9 Packing and delivery (fulfil.js rules, fulfil-routes.js screens and masters)
require('./fulfil-routes').register({ route, tx, db, by, InputError, canDo, commerceGate });
// phase 21: sections 10 and 11 Invoicing, GST and payments (billing.js and money.js rules, money-routes.js screens)
require('./money-routes').register({ route, tx, db, by, InputError, canDo, commerceGate });
// phase 22: sections 12 to 14 Returns, promotions and wallet (the lists of the v23 pages; returns.js, promotions.js rules)
require('./returns-routes').register({ route, tx, db, by, InputError, canDo, commerceGate });
commerce.startBackOrders(db);
setInterval(() => { tx((q) => commerce.sweepHolds(q)).catch((e) => console.error('[hold time]', e.message)); }, 5 * 60e3).unref();

// ---------------------------------------------------------------------------------------------
// Roles and permissions (docs/COMMERCE-SPEC.md 1; migration 20261021_commerce_01_access.sql)
// ---------------------------------------------------------------------------------------------
const foundation = require('./foundation');
const approvalEngine = require('./approval-engine');
/** a permission grid from the admin -> clean { section: { action: bool } } (every other action implies view) */
function cleanGrid(raw) {
  const out = {};
  for (const sec of permissions.SECTION_KEYS) {
    const r = (raw && raw[sec]) || {};
    const acts = permissions.actionsOf(sec);
    const row = Object.fromEntries(acts.map((a) => [a, Boolean(r[a]) && (!permissions.VIEW_ONLY.includes(sec) || a === 'view')]));
    if (acts.slice(1).some((a) => row[a])) row.view = true;
    out[sec] = row;
  }
  return out;
}
async function roleGrid(q, role) {
  if (permissions.isAdminRole(role.role_id)) return permissions.permsFor(role.role_id);
  const [rows] = await q.query(`SELECT ${permissions.PERM_COLS} FROM role_permissions WHERE role_id = ?`, [role.role_id]);
  return permissions.permsFor(role.role_id, rows);
}
async function saveGrid(q, roleId, grid) {
  await q.query('DELETE FROM role_permissions WHERE role_id = ?', [roleId]);
  for (const [sec, g] of Object.entries(grid)) {
    const acts = permissions.actionsOf(sec);
    if (!acts.some((a) => g[a])) continue;
    await q.query(`INSERT INTO role_permissions (role_id, section, ${acts.map((a) => `can_${a}`).join(', ')}) VALUES (?, ?, ${acts.map(() => '?').join(', ')})`,
      [roleId, sec, ...acts.map((a) => (g[a] ? 1 : 0))]);
  }
}
/**
 * role extras from the admin (phase 12a): See cost, Own customers only, the default approval limit -> columns. A person
 * who is not an Admin gives no right, limit or See cost they do not have themselves (foundation.js rules).
 */
function roleExtras(body, before) {
  const out = {
    see_cost: 'see_cost' in body ? (body.see_cost ? 1 : 0) : Number(before ? before.see_cost : 0),
    own_customers_only: 'own_customers_only' in body ? (body.own_customers_only ? 1 : 0) : Number(before ? before.own_customers_only : 0),
  };
  let l;
  try {
    l = 'limit' in body ? foundation.cleanLimit(body.limit, { InputError }) : { kind: before ? before.limit_kind : 'none', amount: before && before.limit_amount !== null ? Number(before.limit_amount) : null };
  } catch (e) { e.code = 'fields'; e.fields = { limit: e.message }; throw e; } // shown under the Default limit field
  return { ...out, limit_kind: l.kind, limit_amount: l.kind === 'amount' ? l.amount : null };
}
function roleWithinMe(req, grid, extras) {
  const me = req.admin;
  if (me.is_admin) return;
  const miss = foundation.missingRights(grid, me);
  if (miss.length) throw new InputError(`You cannot give rights you do not have: ${miss.slice(0, 3).join(', ')}${miss.length > 3 ? ` and ${miss.length - 3} more` : ''}`, 403);
  const l = { kind: extras.limit_kind, amount: extras.limit_amount };
  if (approvalEngine.limitNum(l) > approvalEngine.limitNum(me.limit)) throw new InputError(`Limit: at most your own ${approvalEngine.limitText(me.limit)}`, 403);
  if (extras.see_cost && !me.seesCost) throw new InputError('You cannot give See cost: you do not have it', 403);
}
const roleName = (v) => {
  const n = String(v || '').trim();
  if (n.length < 2 || n.length > 60) throw new InputError('Name: 2 to 60 characters');
  return n;
};

route('get', '/roles', 'users:view', async (req) => {
  const [roles] = await db.query(`SELECT r.role_id, r.name, r.description, r.is_builtin, r.limit_kind, r.limit_amount, r.see_cost, r.own_customers_only, r.updated_by, r.updated_at,
      (SELECT COUNT(*) FROM admin_users a WHERE a.role_id = r.role_id AND a.is_active = 1) AS users
      FROM roles r ORDER BY r.is_builtin DESC, FIELD(r.role_id, 8, 1, 2), r.role_id`); // Super admin, Admin, Sub-admin, then the others
  const out = [];
  for (const r of roles) {
    const builtin = Number(r.is_builtin) === 1;
    const top = permissions.isAdminRole(r.role_id);
    const limit = top ? { kind: 'any', amount: null } : { kind: r.limit_kind, amount: r.limit_amount === null ? null : Number(r.limit_amount) };
    // what this person may change on it: '' = everything they could give; else why not (shown on the role)
    const [[wait]] = await db.query("SELECT approval_id, summary FROM approvals WHERE kind = 'rule_change' AND status = 'pending' AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.dk')) = ?", [`roleperm:${r.role_id}`]);
    const lock = Number(r.role_id) === Number(req.admin.role_id) ? 'Nobody changes a role they hold, so nobody can raise their own limit or rights. Ask an Admin.'
      : top ? `${r.name} has every right, always: it never changes.`
        : Number(r.role_id) === permissions.SUBADMIN_ROLE_ID && !req.admin.is_admin ? 'Only an Admin can change the Sub-admin role.' : '';
    out.push({ ...r, is_builtin: builtin, users: Number(r.users), perms: await roleGrid(db, r), limit, limit_text: approvalEngine.limitText(limit),
      see_cost: top || Number(r.see_cost) === 1, own_customers_only: !top && Number(r.own_customers_only) === 1, lock: lock || null,
      grid_fixed: top, waiting: wait || null }); // Super admin and Admin: fixed in code; Sub-admin and the others: rows
  }
  return { roles: out, sections: permissions.SECTIONS, actions: permissions.ACTIONS, extra: permissions.EXTRA, viewOnly: permissions.VIEW_ONLY };
});

route('post', '/roles', 'users:create', async (req) => tx(async (q) => {
  const name = roleName(req.body.name);
  const [[dup]] = await q.query('SELECT role_id FROM roles WHERE name = ?', [name]);
  if (dup) throw new InputError(`A role called ${name} exists already`, 409);
  const grid = cleanGrid(req.body.perms);
  const extras = roleExtras(req.body, null);
  roleWithinMe(req, grid, extras);
  const [ins] = await q.query('INSERT INTO roles (name, description, limit_kind, limit_amount, see_cost, own_customers_only, is_builtin, created_by) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
    [name, String(req.body.description || '').trim().slice(0, 255) || null, extras.limit_kind, extras.limit_amount, extras.see_cost, extras.own_customers_only, by(req)]);
  await saveGrid(q, ins.insertId, grid);
  await audit(q, { empId: by(req), action: 'create', entity: 'role', entityId: String(ins.insertId), after: { name, perms: grid, ...extras } });
  return { role_id: ins.insertId, name };
}), { status: 201 });

route('put', '/roles/:id', 'users:edit', async (req) => tx(async (q) => {
  const [[role]] = await q.query('SELECT role_id, name, description, is_builtin, limit_kind, limit_amount, see_cost, own_customers_only FROM roles WHERE role_id = ? FOR UPDATE', [Number(req.params.id)]);
  if (!role) throw new InputError('No such role', 404);
  if (Number(role.role_id) === Number(req.admin.role_id)) throw new InputError('Nobody changes a role they hold, so nobody can raise their own limit or rights. Ask an Admin.', 403);
  if (permissions.isAdminRole(role.role_id)) throw new InputError(`${role.name} is built in and cannot be changed`, 409);
  const sub = Number(role.role_id) === permissions.SUBADMIN_ROLE_ID;
  if (sub && !req.admin.is_admin) throw new InputError('Only an Admin can change the Sub-admin role.', 403);
  if (Number(role.is_builtin) && !sub) throw new InputError(`${role.name} is built in and cannot be changed`, 409);
  // Sub-admin: built in (its name stays); an Admin changes its rights and limit like any role's (phase 12b, as v23)
  if (sub && ['name', 'description'].some((k) => k in req.body)) throw new InputError('Sub-admin is built in: its name stays', 409);
  const name = 'name' in req.body ? roleName(req.body.name) : role.name;
  const [[dup]] = await q.query('SELECT role_id FROM roles WHERE name = ? AND role_id <> ?', [name, role.role_id]);
  if (dup) throw new InputError(`A role called ${name} exists already`, 409);
  const beforeGrid = await roleGrid(q, role);
  const grid = 'perms' in req.body ? cleanGrid(req.body.perms) : beforeGrid;
  const extras = roleExtras(req.body, role);
  roleWithinMe(req, grid, extras);
  const description = 'description' in req.body ? String(req.body.description || '').trim().slice(0, 255) || null : role.description;
  // phase 12b: wider rights (any Approve, a higher limit, See cost) wait for a second Admin; the whole change waits
  const nowInfo = await foundation.roleInfo(q, role.role_id);
  const nextInfo = { perms: grid, limit: { kind: extras.limit_kind, amount: extras.limit_amount }, see_cost: Boolean(extras.see_cost) };
  // phase 19 (v23 N10): taking Edit on Customers off a role whose people still own customers waits until they hand over
  if (permissions.can(nowInfo.perms, 'customers', 'edit') && !(grid.customers && grid.customers.edit)) {
    const [owners] = await q.query(`SELECT a.emp_id, (SELECT COUNT(*) FROM customers c WHERE c.owner_emp_id = a.emp_id AND c.merged_into IS NULL) AS n
        FROM admin_users a WHERE a.role_id = ? AND a.is_active = 1 HAVING n > 0`, [role.role_id]);
    for (const o of owners) o.name = await empName(q, o.emp_id);
    if (owners.length) throw new InputError(`Hand over first: ${owners.map((o) => `${o.name} has ${o.n} customer(s)`).join(', ')}. Move them to someone else in Staff (change the person's role there), then take Edit on Customers off ${role.name}.`, 409);
  }
  if (foundation.roleWider(nowInfo, nextInfo)) {
    const wider = [
      ...permissions.SECTION_KEYS.filter((s) => grid[s] && grid[s].approve && !permissions.can(nowInfo.perms, s, 'approve')).map((s) => `Approve on ${(permissions.SECTIONS.find((x) => x.key === s) || {}).label || s}`),
      approvalEngine.limitNum(nextInfo.limit) > approvalEngine.limitNum(nowInfo.limit) ? `limit ${approvalEngine.limitText(nowInfo.limit)} to ${approvalEngine.limitText(nextInfo.limit)}` : '',
      nextInfo.see_cost && !nowInfo.see_cost ? 'See cost' : '',
    ].filter(Boolean);
    const w = await secondAdmin.ask(q, { t: 'roleperm', dk: `roleperm:${role.role_id}`, summary: `Role ${role.name}: ${wider.join(', ')}`,
      payload: { role_id: role.role_id, name, description, perms: grid, extras } }, by(req));
    return { role_id: role.role_id, name, waiting: w.message };
  }
  await q.query('UPDATE roles SET name = ?, description = ?, limit_kind = ?, limit_amount = ?, see_cost = ?, own_customers_only = ?, updated_by = ?, updated_at = UTC_TIMESTAMP() WHERE role_id = ?',
    [name, description, extras.limit_kind, extras.limit_amount, extras.see_cost, extras.own_customers_only, by(req), role.role_id]);
  await saveGrid(q, role.role_id, grid);
  const beforeExtras = { limit_kind: role.limit_kind, limit_amount: role.limit_amount === null ? null : Number(role.limit_amount), see_cost: Number(role.see_cost), own_customers_only: Number(role.own_customers_only) };
  await audit(q, { empId: by(req), action: 'update', entity: 'role', entityId: String(role.role_id), before: { name: role.name, description: role.description, perms: beforeGrid, ...beforeExtras },
    after: { name, description, perms: grid, ...extras } });
  return { role_id: role.role_id, name };
}));

route('delete', '/roles/:id', 'users:delete', async (req) => tx(async (q) => {
  const [[role]] = await q.query('SELECT role_id, name, is_builtin FROM roles WHERE role_id = ? FOR UPDATE', [Number(req.params.id)]);
  if (!role) throw new InputError('No such role', 404);
  if (Number(role.is_builtin)) throw new InputError(`${role.name} is built in and cannot be deleted`, 409);
  const [[used]] = await q.query('SELECT COUNT(*) AS n FROM admin_users WHERE role_id = ?', [role.role_id]);
  if (Number(used.n)) throw new InputError(`${used.n} admin user(s) have ${role.name}: give them another role first`, 409);
  const grid = await roleGrid(q, role);
  await q.query('DELETE FROM roles WHERE role_id = ?', [role.role_id]);
  await audit(q, { empId: by(req), action: 'delete', entity: 'role', entityId: String(role.role_id), before: { name: role.name, perms: grid } });
  return null;
}));

// ---------------------------------------------------------------------------------------------
// Approvals (docs/COMMERCE-SPEC.md 2; logic in approvals.js, approval-engine.js). Open to every signed-in user: the
// queue only lists what the user may see (their godowns, the header picker), and approvals.decide checks the ladder
// (Approve on the section, the godown, the limit, not their own request, not on leave, or as someone's stand-in).
// ---------------------------------------------------------------------------------------------
const asApproval = (e) => (e instanceof approvals.ApprovalError ? new InputError(e.message, e.status) : e);
route('get', '/approvals', 'any', async (req) => {
  const status = ['pending', 'decided', 'mine'].includes(req.query.status) ? req.query.status : 'pending';
  return { rows: await approvals.list(req, status), kinds: approvals.KINDS };
});
route('post', '/approvals/:id/decide', 'any', async (req) => {
  try { return await tx((q) => approvals.decide(q, Number(req.params.id), req.body.decision, req.body.note, req.admin)); } catch (e) { throw asApproval(e); }
});
route('post', '/approvals/:id/withdraw', 'any', async (req) => {
  try { return await tx((q) => approvals.withdraw(q, Number(req.params.id), req.admin)); } catch (e) { throw asApproval(e); }
});
// phase 12b: the person who raised an expired request sends it again (a fresh request with the same details)
route('post', '/approvals/:id/again', 'any', async (req) => {
  try { return await tx((q) => approvals.sendAgain(q, Number(req.params.id), req.admin)); } catch (e) { throw asApproval(e); }
});
// phase 12b: an Admin overrides a waiting rule change while every other Admin is away (applies 24 hours later)
route('post', '/approvals/:id/override', 'any', async (req) => {
  try { return await tx((q) => approvals.setOverride(q, Number(req.params.id), req.body && req.body.reason, req.admin)); } catch (e) { throw asApproval(e); }
});
route('post', '/approvals/:id/override/cancel', 'any', async (req) => {
  try { return await tx((q) => approvals.cancelOverride(q, Number(req.params.id), req.admin, req.body && req.body.note)); } catch (e) { throw asApproval(e); }
});

// phase 12b: the role changes a second Admin approves (the same save as PUT /roles/:id, made then)
secondAdmin.on('roleperm', {
  async recheck(q, p) { const [[r]] = await q.query('SELECT role_id FROM roles WHERE role_id = ?', [p.role_id]); return r ? '' : 'the role is gone'; },
  async apply(q, p, empId) {
    const [[role]] = await q.query('SELECT role_id, name, description, limit_kind, limit_amount, see_cost, own_customers_only FROM roles WHERE role_id = ? FOR UPDATE', [p.role_id]);
    if (!role || permissions.isAdminRole(role.role_id)) return;
    const beforeGrid = await roleGrid(q, role);
    const x = p.extras;
    await q.query('UPDATE roles SET name = ?, description = ?, limit_kind = ?, limit_amount = ?, see_cost = ?, own_customers_only = ?, updated_by = ?, updated_at = UTC_TIMESTAMP() WHERE role_id = ?',
      [p.name, p.description, x.limit_kind, x.limit_amount, x.see_cost, x.own_customers_only, empId, role.role_id]);
    await saveGrid(q, role.role_id, p.perms);
    await audit(q, { empId, action: 'update', entity: 'role', entityId: String(role.role_id), before: { name: role.name, perms: beforeGrid, limit_kind: role.limit_kind, limit_amount: role.limit_amount, see_cost: role.see_cost },
      after: { name: p.name, perms: p.perms, ...x, approved: true } });
  },
});

// ---------------------------------------------------------------------------------------------
// Export to the CA and the month lock (phase 12b, books.js): a finished month only, nothing in it still waiting;
// exporting locks it. Export history lists every month sent and every change allowed after it.
// ---------------------------------------------------------------------------------------------
route('get', '/books', 'reports:view', async (req) => {
  const today = pricing.istToday();
  const prev = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
  const month = books.isMonth(req.query.month) ? String(req.query.month) : prev;
  return { ...(await books.history(db)), month, checks: await books.exportChecks(db, month), can_export: canDo(req, 'reports', 'export') };
});
route('post', '/books/export', 'reports:export', async (req, res) => {
  const month = String((req.body && req.body.month) || '');
  const out = await tx((q) => books.exportMonth(q, month, by(req), reports.journal));
  const head = ['Date', 'Voucher type', 'Voucher no', 'Party', 'Party GSTIN', 'Ledger', 'Debit', 'Credit', 'Narration'];
  const body = csv.stringify([head, ...out.rows.map((x) => [x.date, x.type, x.no, x.party, x.gstin, x.ledger, x.debit, x.credit, x.narration])]);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${out.file}"`, 'Cache-Control': 'no-store' });
  res.send(`\ufeff${body}`);
});

// Foundation (phase 12a): godowns, staff, approval rules, stand-ins - in foundation.js, on the same route helper (before
// the error handler below, so their messages reach the screen, and inside the start-up check of every declaration)
foundation.register({ route, tx, db, by, InputError, canDo });
require('./company').register({ route, tx, db, by, InputError, canDo }); // phase 13: Admin > Company
require('./numbering-admin').register({ route, tx, db, by, InputError, canDo }); // phase 13: Numbering and Switches
require('./catalogue').register({ route, tx, db, by, InputError, canDo }); // phase 14: Masters > Catalogue, Units of measure

// ---------------------------------------------------------------------------------------------
// Notifications (docs/COMMERCE-SPEC.md 5.5f; notifications.js). Settings section (Setup > Notifications): view = events,
// templates, preview, the log; edit = templates, "Send test to me", retry, "Run daily mails now". The on / off of each
// event and the numbers are Commerce settings (PUT /commerce-settings/:key, audited). Every change is audited.
// ---------------------------------------------------------------------------------------------
const notifications = require('./notifications');
const NOTE_STATUS = `CASE WHEN n.status IN ('skipped', 'prepared') THEN n.status WHEN m.status IN ('pending', 'sending') THEN 'queued' ELSE COALESCE(m.status, 'queued') END`;
/** notification_log rows with the state of their mail row */
async function notificationRows(where, args, limit = 200) {
  const [rows] = await db.query(`SELECT n.log_id, n.event_key, n.audience, n.channel, n.recipient, n.recipient_name, n.emp_id, n.lang_code, n.subject, ${NOTE_STATUS} AS status, n.skip_reason,
      n.mail_id, n.customer_id, n.order_id, n.return_id, n.ref, n.is_test, n.created_by, n.created_at, m.attempts, m.last_error, m.sent_at, m.attachments, c.customer_no, c.name AS customer, o.order_no
      FROM notification_log n LEFT JOIN mail_outbox m ON m.mail_id = n.mail_id LEFT JOIN customers c ON c.customer_id = n.customer_id LEFT JOIN orders o ON o.order_id = n.order_id
      WHERE ${where} ORDER BY n.log_id DESC LIMIT ?`, [...args, limit]);
  return rows.map((r) => ({ ...r, is_test: Number(r.is_test) === 1, event_label: (notifications.EVENTS[r.event_key] || {}).label || r.event_key,
    attachments: r.attachments ? JSON.parse(r.attachments).map((x) => x.kind) : [] }));
}
const meFor = async (req) => {
  const [[u]] = await db.query(`SELECT a.emp_id, COALESCE(a.notify_email, e.emp_mail_id) AS email, TRIM(CONCAT(COALESCE(e.emp_first_name, ''), ' ', COALESCE(e.emp_last_name, ''))) AS name
      FROM admin_users a LEFT JOIN staff e ON e.emp_id = a.emp_id WHERE a.emp_id = ?`, [by(req)]);
  return { emp_id: by(req), email: u ? u.email : null, name: (u && u.name) || by(req) };
};
const asNote = (e) => (e && e.status && !(e instanceof InputError) ? new InputError(e.message, e.status) : e);

route('get', '/notifications', 'settings:view', async (req) => {
  const [settings] = await db.query("SELECT setting_key, grp, label, help, value, value_type, tbc, sort_order, updated_by, updated_at FROM commerce_settings WHERE grp IN ('Notifications', 'Staff notifications') ORDER BY grp, sort_order");
  const [tpls] = await db.query('SELECT event_key, lang_code, subject, body, needs_review, updated_by, updated_at FROM notification_templates');
  const [langs] = await db.query('SELECT lang_code, name_en, native_name, is_default FROM languages WHERE is_active = 1 ORDER BY is_default DESC, sort_order, lang_code');
  const [runs] = await db.query(`SELECT job_key, DATE_FORMAT(run_day, '%Y-%m-%d') AS run_day, ran_at, result FROM notification_runs ORDER BY run_day DESC, job_key LIMIT 20`);
  const [counts] = await db.query(`SELECT ${NOTE_STATUS} AS status, COUNT(*) AS n FROM notification_log n LEFT JOIN mail_outbox m ON m.mail_id = n.mail_id
      WHERE n.created_at > UTC_TIMESTAMP() - INTERVAL 7 DAY AND n.is_test = 0 GROUP BY 1`);
  const byKey = Object.fromEntries(settings.map((x) => [x.setting_key, x]));
  return {
    events: Object.entries(notifications.EVENTS).map(([key, ev]) => ({ key, ...ev, daily: notifications.DAILY.includes(key), setting: byKey[notifications.settingKey(key)] || null,
      templates: Object.fromEntries(tpls.filter((t) => t.event_key === key).map((t) => [t.lang_code, { ...t, needs_review: Number(t.needs_review) === 1 }])) })),
    settings: settings.map((x) => ({ ...x, tbc: Number(x.tbc) === 1 })), languages: langs, runs, me: await meFor(req),
    week: Object.fromEntries(counts.map((x) => [x.status, Number(x.n)])),
  };
});

route('put', '/notifications/templates/:event/:lang', 'settings:edit', async (req) => tx(async (q) => {
  const ev = notifications.EVENTS[req.params.event];
  if (!ev) throw new InputError('Unknown event', 404);
  const [[lang]] = await q.query('SELECT lang_code, is_default FROM languages WHERE lang_code = ?', [req.params.lang]);
  if (!lang) throw new InputError('Unknown language', 404);
  const subject = String(req.body.subject ?? '').trim();
  const body = String(req.body.body ?? '').replace(/\r\n/g, '\n').trim();
  const [[before]] = await q.query('SELECT subject, body, needs_review FROM notification_templates WHERE event_key = ? AND lang_code = ? FOR UPDATE', [req.params.event, lang.lang_code]);
  if (!subject && !body) { // empty = this language falls back to the default one
    if (Number(lang.is_default) === 1) throw new InputError('The default language needs a subject and a text');
    if (before) {
      await q.query('DELETE FROM notification_templates WHERE event_key = ? AND lang_code = ?', [req.params.event, lang.lang_code]);
      await audit(q, { empId: by(req), action: 'delete', entity: 'notification_template', entityId: `${req.params.event}/${lang.lang_code}`, before });
    }
    return { removed: true };
  }
  if (!subject || subject.length > 200) throw new InputError('Subject: 1 to 200 characters');
  if (!body || body.length > 5000) throw new InputError('Text: 1 to 5000 characters');
  const bad = notifications.unknownVars(req.params.event, subject, body);
  if (bad.length) throw new InputError(`Unknown placeholder${bad.length > 1 ? 's' : ''} ${bad.map((v) => `{${v}}`).join(', ')}: use ${ev.vars.map((v) => `{${v}}`).join(' ')}`);
  if (before && before.subject === subject && before.body === body && !Number(before.needs_review)) return { changed: false };
  await q.query(`INSERT INTO notification_templates (event_key, lang_code, subject, body, needs_review, updated_by, updated_at) VALUES (?, ?, ?, ?, 0, ?, UTC_TIMESTAMP())
      ON DUPLICATE KEY UPDATE subject = VALUES(subject), body = VALUES(body), needs_review = 0, updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`, [req.params.event, lang.lang_code, subject, body, by(req)]);
  await audit(q, { empId: by(req), action: before ? 'update' : 'create', entity: 'notification_template', entityId: `${req.params.event}/${lang.lang_code}`, before: before || null, after: { subject, body } });
  return { changed: true };
}));

route('post', '/notifications/preview', 'settings:view', async (req) => {
  const b = req.body || {};
  try { return await notifications.preview(db, String(b.event || ''), String(b.lang || ''), { subject: b.subject, body: b.body }, await meFor(req)); } catch (e) { throw asNote(e); }
});

route('post', '/notifications/test', 'settings:edit', async (req) => {
  const b = req.body || {};
  const me = await meFor(req);
  let r;
  try { r = await tx((q) => notifications.sendTest(q, String(b.event || ''), String(b.lang || ''), { subject: b.subject, body: b.body }, me)); } catch (e) { throw asNote(e); }
  const sent = await outboxWorker.sendMailNow(r.mail_id); // at once, like a sign-in code: the answer says what happened
  return { ...r, outcome: sent.status, reason: sent.reason || sent.error || null };
});

route('get', '/notifications/log', 'settings:view', async (req) => {
  const where = ['1 = 1']; const args = [];
  const f = (k) => (typeof req.query[k] === 'string' && req.query[k].trim() ? req.query[k].trim().slice(0, 60) : null);
  if (f('event')) { where.push('n.event_key = ?'); args.push(f('event')); }
  if (f('audience')) { where.push('n.audience = ?'); args.push(f('audience')); }
  if (f('channel')) { where.push('n.channel = ?'); args.push(f('channel')); } // phase 13 Outbox: e-mail / WhatsApp
  if (f('order')) { where.push('o.order_no = ?'); args.push(f('order')); }
  if (f('customer')) { where.push('c.customer_no = ?'); args.push(f('customer')); }
  if (f('q')) { where.push('(n.recipient LIKE ? OR n.subject LIKE ? OR n.ref LIKE ?)'); const like = `%${f('q').replace(/[%_\\]/g, (x) => `\\${x}`)}%`; args.push(like, like, like); }
  if (req.query.tests !== '1') where.push('n.is_test = 0');
  // phase 13 Outbox: the count of each status under the other filters (the status tabs)
  const [counts] = await db.query(`SELECT ${NOTE_STATUS} AS status, COUNT(*) AS n FROM notification_log n LEFT JOIN mail_outbox m ON m.mail_id = n.mail_id
      LEFT JOIN customers c ON c.customer_id = n.customer_id LEFT JOIN orders o ON o.order_id = n.order_id WHERE ${where.join(' AND ')} GROUP BY 1`, args);
  if (f('status')) { where.push(`${NOTE_STATUS} = ?`); args.push(f('status')); }
  return { rows: await notificationRows(where.join(' AND '), args, 300), counts: Object.fromEntries(counts.map((x) => [x.status, Number(x.n)])) };
});

// phase 13 Outbox: one message with the text that was (or would be) sent; WhatsApp copies keep only their line
route('get', '/notifications/log/:id', 'settings:view', async (req) => {
  const [row] = await notificationRows('n.log_id = ?', [Number(req.params.id) || 0], 1);
  if (!row) throw new InputError('Not found', 404);
  const [[m]] = row.mail_id ? await db.query('SELECT text_body, next_attempt_at FROM mail_outbox WHERE mail_id = ?', [row.mail_id]) : [[null]];
  const maker = row.created_by ? await auditNames([row.created_by]) : new Map();
  return { ...row, text_body: m ? m.text_body : null, next_attempt_at: m ? m.next_attempt_at : null, created_by_name: maker.get(row.created_by) || row.created_by };
});

route('post', '/notifications/log/:id/retry', 'settings:edit', async (req) => tx(async (q) => {
  const [[n]] = await q.query('SELECT n.log_id, n.mail_id, m.status, m.attempts, m.last_error FROM notification_log n LEFT JOIN mail_outbox m ON m.mail_id = n.mail_id WHERE n.log_id = ?', [Number(req.params.id)]);
  if (!n) throw new InputError('Not found', 404);
  if (!n.mail_id || n.status !== 'failed') throw new InputError(`Only a failed mail can be sent again (this one is ${n.mail_id ? n.status : 'not sent: skipped'})`, 409);
  await q.query("UPDATE mail_outbox SET status = 'pending', attempts = 0, next_attempt_at = NOW() WHERE mail_id = ?", [n.mail_id]);
  await audit(q, { empId: by(req), action: 'retry', entity: 'notification', entityId: String(n.log_id), before: { status: n.status, attempts: n.attempts, last_error: n.last_error }, after: { status: 'pending', attempts: 0 } });
  return { log_id: n.log_id, status: 'queued' };
}));

route('post', '/notifications/run-daily', 'settings:edit', async (req) => {
  const out = await notifications.runDaily({ force: true, by: by(req) });
  await audit(db, { empId: by(req), action: 'run', entity: 'notification_jobs', entityId: pricing.istToday(), after: Object.fromEntries(out.map((x) => [x.job, x.result])) });
  return out;
});

// ---------------------------------------------------------------------------------------------
// Commerce settings (docs/COMMERCE-SPEC.md 3; commerce-settings.js). Settings section, not behind commerce_enabled
// (the on / off switch lives here).
// ---------------------------------------------------------------------------------------------
function financialYear(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric', month: 'numeric' }).formatToParts(d).map((x) => [x.type, x.value]));
  const y = Number(p.year);
  const start = Number(p.month) >= 4 ? y : y - 1;
  return `${String(start).slice(2)}-${String(start + 1).slice(2)}`;
}
route('get', '/commerce-settings', 'settings:view', async () => {
  const [rows] = await db.query('SELECT setting_key, grp, label, help, value, value_type, options, tbc, sort_order, updated_by, updated_at FROM commerce_settings ORDER BY sort_order, setting_key');
  const lists = {};
  for (const [key, l] of Object.entries(commerceSettings.LISTS)) {
    const [r] = await db.query(`SELECT ${[l.pk, ...Object.keys(l.cols).filter((c) => c !== l.pk)].join(', ')} FROM ${l.table} ORDER BY sort_order, ${l.pk}`);
    lists[key] = { label: l.label, pk: l.pk, auto: l.auto, cols: l.cols, rows: r };
  }
  const [roles] = await db.query('SELECT role_id, name FROM roles ORDER BY role_id');
  const cs = await commerceSettings.read(db);
  const fy = financialYear();
  const yy = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', year: '2-digit' }).format(new Date());
  return {
    settings: rows.map((r) => { const fx = commerceSettings.fixedOf(r.setting_key); return { ...r, tbc: Number(r.tbc) === 1, options: r.options ? JSON.parse(r.options) : null, ...(fx ? { value: fx.value, fixed_from: fx.from } : {}) }; }),
    lists, roles, invoiceDemo: commerceSettings.invoiceIsDemo(cs),
    numbers: { invoice: `${cs.invoice_prefix}/${fy}/${String(cs.invoice_start_no || 1).padStart(4, '0')}`, creditNote: `${cs.credit_note_prefix}/${fy}/0001`, order: `${cs.order_prefix}-${yy}nnnn`, ret: `${cs.return_prefix}-${yy}nnnn`, fy },
  };
});

route('put', '/commerce-settings/:key', 'settings:edit', async (req) => tx(async (q) => {
  const [[row]] = await q.query('SELECT setting_key, value, value_type, options, sw_group FROM commerce_settings WHERE setting_key = ? FOR UPDATE', [req.params.key]);
  if (!row) throw new InputError('Unknown setting', 404);
  if (row.sw_group && !req.admin.is_admin) throw new InputError('Only an Admin changes a switch', 403); // phase 13 (v23: Switches are Admin only)
  const [roles] = await q.query('SELECT role_id FROM roles');
  const checked = commerceSettings.check(row, req.body.value, roles.map((r) => r.role_id));
  if (checked.error) throw new InputError(checked.error);
  if (checked.value === row.value) return { setting_key: row.setting_key, value: row.value };
  // phase 12b: sensible ranges; a looser control, a bank detail or reopening the books waits for a second Admin
  const range = secondAdmin.RANGE[row.setting_key];
  if (range && (Number(checked.value) < range[0] || Number(checked.value) > range[1])) throw new InputError(`From ${range[0]} to ${range[1]}`);
  const label = (await q.query('SELECT label FROM commerce_settings WHERE setting_key = ?', [row.setting_key]))[0][0].label;
  const shown = (v) => (row.value_type === 'bool' ? (v === '1' ? 'on' : 'off') : v === '' ? 'empty' : v);
  if (row.setting_key === 'books_closed_to') {
    if (!req.admin.is_admin) throw new InputError('Only an Admin closes or reopens the books', 403);
    if (checked.value && !pricing.isDate(checked.value)) throw new InputError('A date like 2026-03-31, or empty');
    const firstOfMonth = `${pricing.istToday().slice(0, 8)}01`;
    if (checked.value && checked.value >= firstOfMonth) throw new InputError('Only a finished month can be closed: a date before this month');
    if (row.value && (!checked.value || checked.value < row.value)) {
      const w = await secondAdmin.ask(q, { t: 'books', dk: 'books', summary: `Reopen the books: closed up to ${row.value} to ${checked.value || 'not closed'}`, payload: { value: checked.value } }, by(req));
      return { setting_key: row.setting_key, value: row.value, waiting: w.message };
    }
  } else if (row.setting_key === 'einvoice_mode' && checked.value !== 'off' && (await require('./company').facts(q)).gst_type === 'composition') { // eslint-disable-line global-require
    throw new InputError('A composition dealer makes bills of supply, so e-invoice stays off (Admin > Company, Tax and compliance)');
  } else if (secondAdmin.settingLoosens(row.setting_key, row.value, checked.value)) {
    const w = await secondAdmin.ask(q, { t: 'switch', dk: `switch:${row.setting_key}`, summary: `Switch ${label}: ${shown(row.value)} to ${shown(checked.value)}`, payload: { key: row.setting_key, value: checked.value } }, by(req));
    return { setting_key: row.setting_key, value: row.value, waiting: `${w.message} It loosens a control.` };
  }
  await q.query('UPDATE commerce_settings SET value = ?, updated_by = ?, updated_at = UTC_TIMESTAMP() WHERE setting_key = ?', [checked.value, by(req), row.setting_key]);
  await audit(q, { empId: by(req), action: 'update', entity: 'commerce_setting', entityId: row.setting_key, before: { value: row.value }, after: { value: checked.value } });
  return { setting_key: row.setting_key, value: checked.value };
}));

const listOf = (key) => {
  const l = commerceSettings.LISTS[key];
  if (!l) throw new InputError('Unknown list', 404);
  return l;
};
function listInput(l, body, creating) {
  const { values, errors } = commerceSettings.checkListRow(l, body || {}, { creating });
  if (Object.keys(errors).length) {
    const err = new InputError(Object.values(errors)[0]);
    err.code = 'fields';
    err.fields = errors;
    throw err;
  }
  return values;
}
route('post', '/commerce-settings/lists/:list', 'settings:create', async (req) => tx(async (q) => {
  const l = listOf(req.params.list);
  const v = listInput(l, req.body, true);
  if (!l.auto) {
    const [[dup]] = await q.query(`SELECT ${l.pk} FROM ${l.table} WHERE ${l.pk} = ?`, [v[l.pk]]);
    if (dup) throw new InputError(`${v[l.pk]} exists already`, 409);
  }
  const cols = Object.keys(v);
  const [ins] = await q.query(`INSERT INTO ${l.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => v[c]));
  const id = l.auto ? ins.insertId : v[l.pk];
  await audit(q, { empId: by(req), action: 'create', entity: `list_${req.params.list}`, entityId: String(id), after: v });
  return { id };
}), { status: 201 });

route('put', '/commerce-settings/lists/:list/:id', 'settings:edit', async (req) => tx(async (q) => {
  const l = listOf(req.params.list);
  const v = listInput(l, req.body, false);
  const [[before]] = await q.query(`SELECT * FROM ${l.table} WHERE ${l.pk} = ? FOR UPDATE`, [req.params.id]);
  if (!before) throw new InputError('Not found', 404);
  if (req.params.list === 'locations' && !v.is_active) {
    const [[c]] = await q.query('SELECT COUNT(*) AS n FROM locations WHERE is_active = 1 AND location_id <> ?', [req.params.id]);
    if (!Number(c.n)) throw new InputError('At least one stock location must stay on', 409);
  }
  const cols = Object.keys(v);
  await q.query(`UPDATE ${l.table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE ${l.pk} = ?`, [...cols.map((c) => v[c]), req.params.id]);
  await audit(q, { empId: by(req), action: 'update', entity: `list_${req.params.list}`, entityId: String(req.params.id), before, after: v });
  return { id: req.params.id };
}));

route('delete', '/commerce-settings/lists/:list/:id', 'settings:delete', async (req) => tx(async (q) => {
  const l = listOf(req.params.list);
  const [[before]] = await q.query(`SELECT * FROM ${l.table} WHERE ${l.pk} = ? FOR UPDATE`, [req.params.id]);
  if (!before) throw new InputError('Not found', 404);
  const [[left]] = await q.query(`SELECT COUNT(*) AS n FROM ${l.table} WHERE ${l.pk} <> ?`, [req.params.id]);
  if (!Number(left.n)) throw new InputError('The last row of a list cannot be deleted (switch it off instead)', 409);
  await q.query(`DELETE FROM ${l.table} WHERE ${l.pk} = ?`, [req.params.id]);
  await audit(q, { empId: by(req), action: 'delete', entity: `list_${req.params.list}`, entityId: String(req.params.id), before });
  return null;
}));

router.use('/admin', (err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err instanceof InputError || err instanceof media.UploadError || err instanceof godowns.GodownError || err instanceof books.BooksError
    || err instanceof secondAdmin.GateError || err instanceof approvals.ApprovalError) {
    return res.status(err.status).json({ success: false, message: err.message, ...(err.code ? { code: err.code } : {}), ...(err.fields ? { fields: err.fields } : {}) });
  }
  if (err instanceof multer.MulterError) {
    return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ success: false, message: err.code === 'LIMIT_FILE_SIZE' ? 'The file is too large' : 'Upload one file in the "file" field' });
  }
  if (DB_ERRORS[err.code]) {
    const [status, message] = DB_ERRORS[err.code];
    return res.status(status).json({ success: false, message });
  }
  console.error(`${req.method} ${req.originalUrl} failed:`, err.code || err.message);
  return res.status(500).json({ success: false, message: 'Server error' });
});

// Start-up check: every /admin route must have declared its permission (route() / declare()). An undeclared one would
// be open to every signed-in user, so the API refuses to start instead.
(function assertAllDeclared() {
  const missing = [];
  for (const layer of router.stack) {
    const r = layer.route;
    if (!r || typeof r.path !== 'string' || !r.path.startsWith('/admin')) continue;
    for (const m of Object.keys(r.methods)) if (!DECLARED.has(`${m.toUpperCase()} ${r.path}`)) missing.push(`${m.toUpperCase()} ${r.path}`);
  }
  if (missing.length) throw new Error(`admin routes without a permission declaration: ${missing.join(', ')}`);
}());

module.exports = router;
module.exports.DECLARED = DECLARED; // tests: every route and its permission
