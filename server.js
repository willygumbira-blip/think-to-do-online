// Think To Do Public — server online multi-user.
// Jalankan: node server.js
// Env: PORT, DATABASE_URL (Postgres Neon/Supabase; tanpa ini mode file lokal),
// POLLINATIONS_API_KEY utama, GEMINI_API_KEY fallback, DATA_DIR opsional (mode file).
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATABASE_URL = process.env.DATABASE_URL || '';
const DATABASE_MODE = DATABASE_URL ? 'postgres' : 'file';
if (DATABASE_MODE === 'file') fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- storage JSON ----------
// Mode postgres: seluruh db disimpan sebagai satu baris kv_store(key='db',
// value JSONB), sehingga user/session/task/foto (data URL) permanen antar
// restart/redeploy. Mode file: perilaku lama (data/db.json + file uploads).
let db = { users: [], sessions: {}, tasks: [] };
function normalizeDb(value) {
  const out = { users: [], sessions: {}, tasks: [] };
  if (value && typeof value === 'object') {
    if (Array.isArray(value.users)) out.users = value.users;
    if (value.sessions && typeof value.sessions === 'object' && !Array.isArray(value.sessions)) out.sessions = value.sessions;
    if (Array.isArray(value.tasks)) out.tasks = value.tasks;
  }
  return out;
}
try { db = normalizeDb(JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) { /* mulai kosong */ }

let pgPool = null;
function postgresSsl() {
  if (/sslmode=disable/i.test(DATABASE_URL)) return false;
  try {
    const host = new URL(DATABASE_URL).hostname;
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return false;
  } catch (e) { /* biarkan pg yang memvalidasi URL */ }
  // Neon/Supabase mewajibkan TLS; sertifikat pooler mereka tidak selalu
  // terverifikasi rantai CA Node, jadi enkripsi tetap dipakai tanpa verify.
  return { rejectUnauthorized: false };
}
async function initDatabase() {
  if (DATABASE_MODE !== 'postgres') return;
  const { Pool } = require('pg');
  pgPool = new Pool({ connectionString: DATABASE_URL, ssl: postgresSsl(), max: 1 });
  await pgPool.query(
    'CREATE TABLE IF NOT EXISTS kv_store (' +
    'key TEXT PRIMARY KEY, value JSONB NOT NULL, ' +
    'updated_at TIMESTAMPTZ NOT NULL DEFAULT now())'
  );
  const found = await pgPool.query('SELECT value FROM kv_store WHERE key = $1', ['db']);
  if (found.rows.length) {
    db = normalizeDb(found.rows[0].value);
  } else {
    // Baris pertama: seed dari db file lokal bila ada (migrasi awal), lalu simpan.
    await pgPool.query(
      'INSERT INTO kv_store (key, value) VALUES ($1, $2::jsonb) ' +
      'ON CONFLICT (key) DO NOTHING',
      ['db', JSON.stringify(db)]
    );
    const seeded = await pgPool.query('SELECT value FROM kv_store WHERE key = $1', ['db']);
    if (seeded.rows.length) db = normalizeDb(seeded.rows[0].value);
  }
}

let saveTimer = null;
let saveWaiters = [];
let saveInFlight = null;
let saveDirtyAgain = false;
async function writeDb() {
  if (DATABASE_MODE === 'postgres') {
    await pgPool.query(
      'INSERT INTO kv_store (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ' +
      'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      ['db', JSON.stringify(db)]
    );
  } else {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  }
}
async function flushSave() {
  if (saveInFlight) { saveDirtyAgain = true; return saveInFlight; }
  saveInFlight = (async () => {
    do {
      saveDirtyAgain = false;
      await writeDb();
    } while (saveDirtyAgain);
  })();
  try { await saveInFlight; } finally { saveInFlight = null; }
}
// Debounce async: banyak save() beruntun digabung jadi satu tulis.
// Mengembalikan promise agar route penting bisa `await save()` dan data
// benar-benar tertulis sebelum respons dikirim (penting di serverless).
function save() {
  return new Promise((resolve, reject) => {
    saveWaiters.push({ resolve, reject });
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      const waiters = saveWaiters;
      saveWaiters = [];
      try {
        await flushSave();
        waiters.forEach(w => w.resolve());
      } catch (e) {
        console.error('Gagal menyimpan database:', e.message);
        waiters.forEach(w => w.reject(e));
      }
    }, 50);
  });
}

// ---------- auth helpers ----------
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function newUser(username, password, name) {
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    id: crypto.randomUUID(), username, name: name || username,
    salt, passHash: hashPassword(password, salt),
    photo: null, cartoon: null, cartoonStatus: 'none', cartoonError: null, // none|pending|ready|fallback|error
    createdAt: Date.now(),
  };
}
function checkPassword(user, password) {
  const h = Buffer.from(hashPassword(password, user.salt), 'hex');
  const stored = Buffer.from(user.passHash, 'hex');
  return h.length === stored.length && crypto.timingSafeEqual(h, stored);
}
function publicUser(u) {
  return { id: u.id, username: u.username, name: u.name, photo: u.photo, cartoon: u.cartoon, cartoonStatus: u.cartoonStatus, cartoonError: u.cartoonError || null };
}
function authUser(req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const userId = db.sessions[m[1]];
  return db.users.find(u => u.id === userId) || null;
}

// ---------- http helpers ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > (limit || 2 * 1024 * 1024)) { reject(new Error('body terlalu besar')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  return raw ? JSON.parse(raw) : {};
}
const MIME = { '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.css': 'text/css', '.js': 'text/javascript' };

// ---------- cartoon: Pollinations utama, Gemini fallback ----------
const CARTOON_PROMPT = 'Turn the person in this photo into a cute 3D Pixar-style cartoon character portrait, friendly smile, wearing a green hoodie, clean plain background, head and shoulders, no text. Keep the person recognizable.';

function photoBytes(user) {
  // Mode postgres: foto adalah data URL di record user.
  // Mode file: foto adalah path /uploads/... di disk lokal.
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(user.photo || '');
  if (m) return { buf: Buffer.from(m[2], 'base64'), mime: m[1], filename: 'photo' + (m[1] === 'image/png' ? '.png' : m[1] === 'image/webp' ? '.webp' : '.jpg') };
  const file = path.join(UPLOAD_DIR, path.basename(user.photo));
  const mime = user.photo.endsWith('.png') ? 'image/png' : user.photo.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
  return { buf: fs.readFileSync(file), mime, filename: path.basename(file) };
}

async function saveCartoon(user, buf, ext) {
  if (DATABASE_MODE === 'postgres') {
    const mime = ext === '.jpg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
    user.cartoon = 'data:' + mime + ';base64,' + buf.toString('base64');
  } else {
    const name = 'cartoon-' + user.id + '-' + Date.now() + ext;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
    user.cartoon = '/uploads/' + name;
  }
  user.cartoonStatus = 'ready';
  user.cartoonError = null;
  await save();
  return user.cartoonStatus;
}

async function cartoonPollinations(user) {
  const key = process.env.POLLINATIONS_API_KEY;
  const photo = photoBytes(user);
  const model = process.env.POLLINATIONS_IMAGE_MODEL || 'black-forest-labs/flux.2-klein-4b';
  const form = new FormData();
  form.append('image', new Blob([photo.buf], { type: photo.mime }), photo.filename);
  form.append('prompt', CARTOON_PROMPT);
  form.append('model', model);
  form.append('size', '1024x1024');
  form.append('response_format', 'b64_json');
  const resp = await fetch('https://gen.pollinations.ai/v1/images/edits', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key },
    body: form,
  });
  if (!resp.ok) {
    const bodyText = (await resp.text()).split(key).join('[key]').slice(0, 500);
    console.error('Pollinations API error', resp.status, bodyText);
    throw new Error('Pollinations API ' + resp.status + ': ' + bodyText.slice(0, 300));
  }
  const data = await resp.json();
  const item = (data.data || [])[0] || {};
  if (item.b64_json) return saveCartoon(user, Buffer.from(item.b64_json, 'base64'), '.png');
  if (item.url) {
    const imgResp = await fetch(item.url);
    if (!imgResp.ok) throw new Error('Pollinations: gagal unduh hasil ' + imgResp.status);
    const ext = (imgResp.headers.get('content-type') || '').includes('jpeg') ? '.jpg' : '.png';
    return saveCartoon(user, Buffer.from(await imgResp.arrayBuffer()), ext);
  }
  const snippet = JSON.stringify(data).split(key).join('[key]').slice(0, 500);
  console.error('Pollinations tidak mengembalikan gambar', snippet);
  throw new Error('Pollinations tidak mengembalikan gambar: ' + snippet.slice(0, 300));
}

async function cartoonGemini(user) {
  const key = process.env.GEMINI_API_KEY;
  const photo = photoBytes(user);
  const b64 = photo.buf.toString('base64');
  const mime = photo.mime === 'image/webp' ? 'image/jpeg' : photo.mime;
  const model = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ parts: [
        { text: CARTOON_PROMPT },
        { inlineData: { mimeType: mime, data: b64 } },
      ] }],
    }),
  });
  if (!resp.ok) {
    const bodyText = (await resp.text()).split(key).join('[key]').slice(0, 500);
    console.error('Gemini API error', resp.status, bodyText);
    throw new Error('Gemini API ' + resp.status + ': ' + bodyText.slice(0, 300));
  }
  const data = await resp.json();
  const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
  const img = parts.find(p => p.inlineData && p.inlineData.data);
  if (!img) {
    const snippet = JSON.stringify(data).split(key).join('[key]').slice(0, 500);
    console.error('Gemini tidak mengembalikan gambar', snippet);
    throw new Error('Gemini tidak mengembalikan gambar: ' + snippet.slice(0, 300));
  }
  const ext = (img.inlineData.mimeType || 'image/png').includes('jpeg') ? '.jpg' : '.png';
  return saveCartoon(user, Buffer.from(img.inlineData.data, 'base64'), ext);
}

async function generateCartoon(user) {
  if (!user.photo) throw new Error('Upload foto dulu');
  const providers = [];
  if (process.env.POLLINATIONS_API_KEY) providers.push(['Pollinations', cartoonPollinations]);
  if (process.env.GEMINI_API_KEY) providers.push(['Gemini', cartoonGemini]);
  if (!providers.length) {
    user.cartoon = user.photo;
    user.cartoonStatus = 'fallback';
    user.cartoonError = 'POLLINATIONS_API_KEY dan GEMINI_API_KEY belum diset di server';
    await save();
    return user.cartoonStatus;
  }
  const errors = [];
  for (const [name, fn] of providers) {
    try { return await fn(user); }
    catch (e) { console.error(name + ' gagal:', e.message); errors.push(e.message); }
  }
  throw new Error(errors.join(' | '));
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    // static frontend
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      return res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')));
    }
    if (req.method === 'GET' && p.startsWith('/uploads/')) {
      const file = path.join(UPLOAD_DIR, path.basename(p));
      if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
      return res.end(fs.readFileSync(file));
    }
    if (req.method === 'GET' && p === '/api/health') { const g = process.env.GEMINI_API_KEY || ''; const pk = process.env.POLLINATIONS_API_KEY || ''; return sendJson(res, 200, { ok: true, pollinationsKeyPresent: !!pk, pollinationsKeyLength: pk.length, geminiKeyPresent: !!g, geminiKeyLength: g.length, database: DATABASE_MODE }); }

    if (req.method === 'POST' && p === '/api/register') {
      const { username, password, name } = await readJson(req);
      if (!username || !/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) return sendJson(res, 400, { error: 'Username 3-32 karakter: huruf, angka, _ . -' });
      if (!password || password.length < 6) return sendJson(res, 400, { error: 'Password minimal 6 karakter' });
      if (db.users.some(x => x.username.toLowerCase() === username.toLowerCase())) return sendJson(res, 409, { error: 'Username sudah dipakai' });
      const user = newUser(username, password, name);
      db.users.push(user); await save();
      const token = crypto.randomBytes(32).toString('hex');
      db.sessions[token] = user.id; await save();
      return sendJson(res, 201, { token, user: publicUser(user) });
    }
    if (req.method === 'POST' && p === '/api/login') {
      const { username, password } = await readJson(req);
      const user = db.users.find(x => x.username.toLowerCase() === String(username || '').toLowerCase());
      if (!user || !checkPassword(user, String(password || ''))) return sendJson(res, 401, { error: 'Username atau password salah' });
      const token = crypto.randomBytes(32).toString('hex');
      db.sessions[token] = user.id; await save();
      return sendJson(res, 200, { token, user: publicUser(user) });
    }

    const user = authUser(req);
    if (!user) return sendJson(res, 401, { error: 'Belum login' });

    if (req.method === 'POST' && p === '/api/logout') {
      const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
      if (m) delete db.sessions[m[1]];
      await save(); return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/me') return sendJson(res, 200, { user: publicUser(user) });
    if (req.method === 'POST' && p === '/api/profile') {
      const { name } = await readJson(req);
      if (name) user.name = String(name).slice(0, 60);
      await save(); return sendJson(res, 200, { user: publicUser(user) });
    }
    if (req.method === 'POST' && p === '/api/photo') {
      const { dataUrl } = await readJson(req, 4 * 1024 * 1024);
      const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(dataUrl || '');
      if (!m) return sendJson(res, 400, { error: 'Foto harus data URL jpeg/png/webp' });
      if (DATABASE_MODE === 'postgres') {
        // Permanen: data URL base64 langsung di record user (ikut JSONB).
        user.photo = dataUrl;
      } else {
        const ext = m[1] === 'jpeg' ? '.jpg' : '.' + m[1];
        const name = 'photo-' + user.id + '-' + Date.now() + ext;
        fs.writeFileSync(path.join(UPLOAD_DIR, name), Buffer.from(m[2], 'base64'));
        user.photo = '/uploads/' + name;
      }
      user.cartoonStatus = 'pending'; user.cartoonError = null;
      await save();
      return sendJson(res, 200, { user: publicUser(user) });
    }
    if (req.method === 'POST' && p === '/api/cartoon') {
      if (!user.photo) return sendJson(res, 400, { error: 'Upload foto dulu' });
      try {
        const status = await generateCartoon(user);
        return sendJson(res, 200, { user: publicUser(user), cartoonStatus: status, note: status === 'fallback' ? user.cartoonError : null });
      } catch (e) {
        console.error('generateCartoon gagal:', e.message);
        user.cartoon = user.photo; user.cartoonStatus = 'error'; user.cartoonError = e.message; await save();
        return sendJson(res, 200, { user: publicUser(user), cartoonStatus: 'error', note: 'Kartun gagal dibuat, foto asli dipakai: ' + e.message, error: e.message });
      }
    }

    // tasks CRUD (per user)
    if (p === '/api/tasks' && req.method === 'GET') {
      return sendJson(res, 200, { tasks: db.tasks.filter(t => t.userId === user.id) });
    }
    if (p === '/api/tasks' && req.method === 'POST') {
      const b = await readJson(req);
      if (!b.title) return sendJson(res, 400, { error: 'Judul/perihal wajib' });
      const task = {
        id: crypto.randomUUID(), userId: user.id,
        title: String(b.title).slice(0, 200),
        date: b.date || new Date().toISOString().slice(0, 10),
        divisi: String(b.divisi || '').slice(0, 80),
        memo: String(b.memo || '').slice(0, 80),
        pic: String(b.pic || '').slice(0, 80),
        phone: String(b.phone || '').slice(0, 30),
        designer: String(b.designer || '').slice(0, 80),
        done: false, createdAt: Date.now(),
      };
      db.tasks.push(task); await save();
      return sendJson(res, 201, { task });
    }
    const taskMatch = /^\/api\/tasks\/([^/]+)(\/toggle)?$/.exec(p);
    if (taskMatch) {
      const task = db.tasks.find(t => t.id === taskMatch[1] && t.userId === user.id);
      if (!task) return sendJson(res, 404, { error: 'Tugas tidak ditemukan' });
      if (req.method === 'POST' && taskMatch[2]) { task.done = !task.done; await save(); return sendJson(res, 200, { task }); }
      if (req.method === 'PUT') {
        const b = await readJson(req);
        ['title', 'date', 'divisi', 'memo', 'pic', 'phone', 'designer'].forEach(k => { if (b[k] !== undefined) task[k] = String(b[k]).slice(0, 200); });
        if (b.done !== undefined) task.done = !!b.done;
        await save(); return sendJson(res, 200, { task });
      }
      if (req.method === 'DELETE') {
        db.tasks = db.tasks.filter(t => t.id !== task.id); await save();
        return sendJson(res, 200, { ok: true });
      }
    }
    return sendJson(res, 404, { error: 'Endpoint tidak ditemukan' });
  } catch (e) {
    return sendJson(res, 500, { error: e.message });
  }
});

initDatabase()
  .then(() => {
    server.listen(PORT, () => console.log('Think To Do Public jalan di port ' + PORT + ' | Database: ' + DATABASE_MODE + ' | Pollinations: ' + (process.env.POLLINATIONS_API_KEY ? 'aktif' : 'tidak ada') + ' | Gemini: ' + (process.env.GEMINI_API_KEY ? 'aktif' : 'tidak ada')));
  })
  .catch(e => {
    // DATABASE_URL diset tapi gagal: berhenti keras, jangan diam-diam
    // jatuh ke mode file yang datanya bisa hilang.
    console.error('Gagal inisialisasi database Postgres:', e.message);
    process.exit(1);
  });
