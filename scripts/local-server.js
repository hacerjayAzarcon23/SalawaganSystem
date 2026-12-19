'use strict';
/**
 * Barangay Salawagan Document Services — local server
 * Zero npm dependencies. Requires Node.js 22.13+ (uses the built-in node:sqlite module).
 *
 *   npm run start:local -> http://localhost:3000
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '127.0.0.1';
const DB_FILE = process.env.DB_FILE || path.join(__dirname, '..', 'database', 'salawagan.db');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BODY = 100 * 1024 * 1024; // uploaded images/PDFs are stored as base64

// ---------- database ----------
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));

const json = (v) => JSON.stringify(v);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v) => (v === undefined || v === null ? null : String(v));

// Table definitions: how a record maps onto searchable columns
const TABLES = {
  users: { cols: (u) => ({ role: str(u.role), name: str(u.name), username: str(u.username), email: str(u.email), status: str(u.status) }) },
  requests: { cols: (r) => ({ ref: str(r.ref), user_id: str(r.userId), document: str(r.document), status: str(r.status), created_at: str(r.createdAt) }) },
  activities: { cols: (a) => ({ actor: str(a.actor), action: str(a.action), time: str(a.time) }) },
  notifications: { cols: (n) => ({ user_id: str(n.userId), title: str(n.title), is_read: n.read ? 1 : 0, time: str(n.time) }) },
  staff_income: { cols: (s) => ({ staff_id: str(s.staffId), date: str(s.date), amount: num(s.amount) }) },
};
const KEY_TO_TABLE = { users: 'users', requests: 'requests', activities: 'activities', notifications: 'notifications', staffIncome: 'staff_income' };
const LIST_KEYS = new Set([...Object.keys(KEY_TO_TABLE), 'masterResidents']);

function syncTable(table, items) {
  const { cols } = TABLES[table];
  const existing = new Map(db.prepare(`SELECT id, seq, data FROM ${table}`).all().map((r) => [r.id, r]));
  const seen = new Set();
  const colNames = Object.keys(cols({}));
  const upsert = db.prepare(
    `INSERT INTO ${table} (id, seq, ${colNames.join(', ')}, data) VALUES (?, ?, ${colNames.map(() => '?').join(', ')}, ?)
     ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, ${colNames.map((c) => `${c} = excluded.${c}`).join(', ')}, data = excluded.data`
  );
  items.forEach((item, seq) => {
    if (!item || typeof item !== 'object') return;
    let id = item.id;
    if (typeof id !== 'string' || !id) id = `legacy-${table}-${seq}`;
    if (seen.has(id)) {
      throw Object.assign(new Error(`Duplicate record ID in ${table}.`), { status: 400 });
    }
    seen.add(id);
    const data = json(item);
    const old = existing.get(id);
    if (old && old.seq === seq && old.data === data) return; // unchanged
    const c = cols(item);
    upsert.run(id, seq, ...colNames.map((k) => c[k]), data);
  });
  const del = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
  for (const id of existing.keys()) if (!seen.has(id)) del.run(id);
}

function syncMasterResidents(items) {
  const rows = db.prepare('SELECT data FROM master_residents ORDER BY seq').all().map((r) => r.data);
  const next = items.map(json);
  if (rows.length === next.length && rows.every((d, i) => d === next[i])) return;
  db.exec('DELETE FROM master_residents');
  const ins = db.prepare('INSERT INTO master_residents (seq, name, address, purok, email, data) VALUES (?, ?, ?, ?, ?, ?)');
  items.forEach((m, i) => ins.run(i, str(m?.name), str(m?.address), str(m?.purok), str(m?.email), json(m)));
}

function bumpVersion() {
  const cur = Number(db.prepare("SELECT value FROM meta WHERE key = '__version'").get()?.value) || 0;
  db.prepare("INSERT INTO meta (key, value) VALUES ('__version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(cur + 1));
  return cur + 1;
}
const getVersion = () => Number(db.prepare("SELECT value FROM meta WHERE key = '__version'").get()?.value) || 0;

function isEmpty() {
  return db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
}

function readAll() {
  const out = {};
  for (const [key, table] of Object.entries(KEY_TO_TABLE)) {
    out[key] = db.prepare(`SELECT data FROM ${table} ORDER BY seq`).all().map((r) => JSON.parse(r.data));
  }
  out.masterResidents = db.prepare('SELECT data FROM master_residents ORDER BY seq').all().map((r) => JSON.parse(r.data));
  for (const row of db.prepare("SELECT key, value FROM meta WHERE key NOT LIKE '\\_\\_%' ESCAPE '\\'").all()) out[row.key] = JSON.parse(row.value);
  return out;
}

function writeAll(state) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [key, table] of Object.entries(KEY_TO_TABLE)) syncTable(table, Array.isArray(state[key]) ? state[key] : []);
    syncMasterResidents(Array.isArray(state.masterResidents) ? state.masterResidents : []);
    const keep = new Set();
    const up = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const [key, value] of Object.entries(state)) {
      if (LIST_KEYS.has(key) || key.startsWith('__') || value === undefined) continue;
      keep.add(key);
      up.run(key, json(value));
    }
    const del = db.prepare('DELETE FROM meta WHERE key = ?');
    for (const { key } of db.prepare("SELECT key FROM meta WHERE key NOT LIKE '\\_\\_%' ESCAPE '\\'").all()) if (!keep.has(key)) del.run(key);
    const version = bumpVersion();
    db.exec('COMMIT');
    return version;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---------- http ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp',
};

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : json(body);
  res.writeHead(status, {
    'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers,
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleApi(req, res, pathname) {
  if (pathname === '/api/health' && req.method === 'GET') return send(res, 200, { ok: true, db: path.basename(DB_FILE), version: getVersion(), authMode: false });
  if (pathname === '/api/db/version' && req.method === 'GET') return send(res, 200, { version: getVersion() });
  if (pathname === '/api/db' && req.method === 'GET') {
    return send(res, 200, isEmpty() ? { empty: true, version: getVersion() } : { empty: false, version: getVersion(), db: readAll() });
  }
  if (pathname === '/api/db' && req.method === 'PUT') {
    let parsed;
    try { parsed = JSON.parse(await readBody(req)); } catch (e) { if (e.status) throw e; return send(res, 400, { error: 'Invalid JSON' }); }
    const state = parsed && parsed.db;
    if (!state || typeof state !== 'object' || !Array.isArray(state.users)) return send(res, 400, { error: 'Body must be { db: { users: [...], ... } }' });
    if (!state.users.some((u) => u && u.role === 'admin')) return send(res, 400, { error: 'Refusing to save: no administrator account present' });
    return send(res, 200, { ok: true, version: writeAll(state) });
  }
  return send(res, 404, { error: 'Unknown API route' });
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== PUBLIC_DIR) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return serveStatic(req, res, pathname);
  } catch (err) {
    if (!err.status || err.status >= 500) console.error(err);
    if (!res.headersSent) send(res, err.status || 500, { error: err.message || 'Server error' });
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`\n  Barangay Salawagan Document Services`);
    console.log(`  App:       http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    console.log(`  Database:  ${DB_FILE}\n`);
  });
  const shutdown = () => { server.close(); try { db.close(); } catch {} process.exit(0); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
}
module.exports = { server, db };
