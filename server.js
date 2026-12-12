'use strict';
/**
 * PepeUpz — сервер.
 *  • раздаёт public/index.html (с gzip/brotli и ETag);
 *  • API комнат для режима Battle:
 *      GET  /api/lobbies          — список публичных комнат
 *      POST /api/create           — создать комнату
 *      POST /api/join             — войти (по id или коду; dry:true — только узнать цену)
 *      POST /api/cancel           — отменить свою комнату
 *      GET  /api/state?id=&pid=   — состояние комнаты (опрос клиентом)
 *      GET  /healthz              — проверка живости для Render
 *
 * Без внешних зависимостей. Состояние хранится в памяти (один инстанс).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 10000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

/* ---------------- настройки игры (должны совпадать с клиентом) ---------------- */
const MAX_CASES = 10;
const ROUND_MS = 5500;        // ROUND в клиенте
const INTRO_MS = 5200;        // заставка VS + отсчёт 3-2-1
const REVEAL_AHEAD_MS = 2500; // за сколько до старта раунда отдаём его результат
const LIST_FRESH_MS = 45_000; // комната видна в списке, если создатель «на связи»
const WAIT_TTL_MS = 10 * 60_000;
const END_GRACE_MS = 90_000;
const MAX_LOBBIES = 1000;
const MAX_BODY = 64 * 1024;
const RATE_LIMIT = 900;       // запросов в минуту с одного IP (опрос идёт часто)

/* ---------------- утилиты ---------------- */
const rid = (n = 8) => crypto.randomBytes(n).toString('hex');
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeCode() {
  let c = '';
  for (let i = 0; i < 6; i++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return c;
}
function pickWeighted(items) {
  const total = items.reduce((s, g) => s + g.p, 0);
  let x = (crypto.randomInt(1_000_000_000) / 1_000_000_000) * total;
  for (let i = 0; i < items.length; i++) {
    x -= items[i].p;
    if (x <= 0) return i;
  }
  return items.length - 1;
}
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* ---------------- комнаты ---------------- */
const lobbies = new Map(); // id -> lobby
const codes = new Map();   // code -> id

function lobbyCost(l) { return l.cases.reduce((s, c) => s + c.p, 0); }

function validateCases(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_CASES) {
    throw new HttpError(400, 'Выберите от 1 до ' + MAX_CASES + ' кейсов');
  }
  return raw.map(c => {
    if (!c || typeof c.t !== 'string' || !c.t.trim() || c.t.length > 80) throw new HttpError(400, 'Некорректный кейс');
    const price = Number(c.p);
    if (!Number.isFinite(price) || price < 0 || price > 10_000_000) throw new HttpError(400, 'Некорректная цена кейса');
    if (!Array.isArray(c.items) || c.items.length < 1 || c.items.length > 300) throw new HttpError(400, 'Некорректное содержимое кейса');
    const items = c.items.map(i => {
      const p = Number(i && i.p), v = Number(i && i.v);
      if (!i || typeof i.n !== 'string' || i.n.length > 120 || !Number.isFinite(p) || p < 0 || !Number.isFinite(v) || v < 0) {
        throw new HttpError(400, 'Некорректный предмет');
      }
      return { n: i.n, v, p };
    });
    if (!items.some(i => i.p > 0)) throw new HttpError(400, 'Некорректные шансы предметов');
    return { t: c.t.trim(), p: price, items };
  });
}
function cleanNick(n) {
  const s = String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);
  return s || 'Игрок' + (1000 + crypto.randomInt(9000));
}
function getLobby(id) {
  const l = lobbies.get(String(id || ''));
  if (!l) throw new HttpError(404, 'Комната закрыта');
  return l;
}
function dropLobby(l) {
  lobbies.delete(l.id);
  if (l.code) codes.delete(l.code);
}
function startMatch(l, now) {
  l.matchStart = now;
  l.rounds = l.cases.map((c, r) => ({
    round: r,
    idx: [pickWeighted(c.items), pickWeighted(c.items)],
    seed: crypto.randomInt(1, 2_147_483_647),
    startAt: now + INTRO_MS + r * ROUND_MS,
  }));
  l.endAt = now + INTRO_MS + l.cases.length * ROUND_MS;
}

function apiLobbies() {
  const now = Date.now();
  const list = [];
  for (const l of lobbies.values()) {
    if (l.visibility !== 'public' || l.players.length !== 1) continue;
    if (now - l.seen[0] > LIST_FRESH_MS) continue;
    list.push({ id: l.id, nick: l.players[0], cases: l.cases.map(c => c.t), cost: lobbyCost(l), at: l.createdAt });
  }
  list.sort((a, b) => b.at - a.at);
  return { lobbies: list.slice(0, 50).map(({ at, ...rest }) => rest) };
}

function apiCreate(body) {
  if (lobbies.size >= MAX_LOBBIES) throw new HttpError(503, 'Сервер перегружен, попробуйте позже');
  const cases = validateCases(body.cases);
  const visibility = body.visibility === 'private' ? 'private' : 'public';
  const now = Date.now();
  const pid = rid(12);
  const l = {
    id: rid(6), visibility, cases, code: null,
    players: [cleanNick(body.nick)], pids: [pid], seen: [now, 0],
    createdAt: now, matchStart: 0, rounds: [], endAt: 0,
  };
  if (visibility === 'private') {
    do { l.code = makeCode(); } while (codes.has(l.code));
    codes.set(l.code, l.id);
  }
  lobbies.set(l.id, l);
  return { lobbyId: l.id, pid, code: l.code };
}

function apiJoin(body) {
  let l;
  if (body.code) {
    const id = codes.get(String(body.code).trim().toUpperCase());
    if (!id) throw new HttpError(404, 'Комната с таким кодом не найдена');
    l = getLobby(id);
  } else {
    l = getLobby(body.id);
  }
  if (l.players.length !== 1) throw new HttpError(409, 'Комната уже занята');
  if (Date.now() - l.seen[0] > WAIT_TTL_MS) { dropLobby(l); throw new HttpError(404, 'Комната закрыта'); }
  const cost = lobbyCost(l);
  if (body.dry) return { cost, cases: l.cases.map(c => c.t), nick: l.players[0] };

  const now = Date.now();
  const pid = rid(12);
  l.players.push(cleanNick(body.nick));
  l.pids.push(pid);
  l.seen[1] = now;
  startMatch(l, now);
  return { lobbyId: l.id, pid, cost };
}

function apiCancel(body) {
  const l = lobbies.get(String(body.id || ''));
  if (!l) return { ok: true };
  if (l.pids[0] !== body.pid) throw new HttpError(403, 'Нет доступа');
  if (l.players.length !== 1) throw new HttpError(409, 'Соперник уже вошёл');
  dropLobby(l);
  return { ok: true };
}

function apiState(query) {
  const l = getLobby(query.get('id'));
  const you = l.pids.indexOf(query.get('pid'));
  if (you < 0) throw new HttpError(403, 'Нет доступа');
  const now = Date.now();
  l.seen[you] = now;
  const revealed = l.rounds
    .filter(r => now >= r.startAt - REVEAL_AHEAD_MS)
    .map(r => ({ round: r.round, idx: r.idx, seed: r.seed, startAt: r.startAt }));
  return {
    now,
    you,
    players: l.players,
    cases: l.cases,
    code: l.code,
    revealed,
  };
}

/* уборка протухших комнат */
setInterval(() => {
  const now = Date.now();
  for (const l of lobbies.values()) {
    if (l.players.length === 1) {
      if (now - l.seen[0] > WAIT_TTL_MS) dropLobby(l);
    } else if (now > l.endAt + END_GRACE_MS) {
      dropLobby(l);
    }
  }
}, 15_000).unref();

/* ---------------- HTTP-обвязка ---------------- */
const rate = new Map(); // ip -> {n, reset}
function limited(ip) {
  const now = Date.now();
  let r = rate.get(ip);
  if (!r || now > r.reset) { r = { n: 0, reset: now + 60_000 }; rate.set(ip, r); }
  return ++r.n > RATE_LIMIT;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of rate) if (now > v.reset) rate.delete(k); }, 60_000).unref();

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  return (xf ? String(xf).split(',')[0].trim() : req.socket.remoteAddress) || 'unknown';
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'Слишком большой запрос')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch (e) { reject(new HttpError(400, 'Некорректный JSON')); }
    });
    req.on('error', reject);
  });
}
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

async function handleApi(req, res, url) {
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const p = url.pathname;
  if (req.method === 'GET' && p === '/api/lobbies') return sendJson(res, 200, apiLobbies());
  if (req.method === 'GET' && p === '/api/state') return sendJson(res, 200, apiState(url.searchParams));
  if (req.method === 'POST') {
    const body = await readJson(req);
    if (p === '/api/create') return sendJson(res, 200, apiCreate(body));
    if (p === '/api/join') return sendJson(res, 200, apiJoin(body));
    if (p === '/api/cancel') return sendJson(res, 200, apiCancel(body));
  }
  throw new HttpError(404, 'Неизвестный метод API');
}

/* ---------------- статика ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.mp4': 'video/mp4',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt']);
const fileCache = new Map(); // abs -> {mtimeMs, size, etag, raw, gz, br}

function loadFile(abs) {
  const st = fs.statSync(abs);
  const hit = fileCache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  const ext = path.extname(abs).toLowerCase();
  const raw = fs.readFileSync(abs);
  const entry = {
    mtimeMs: st.mtimeMs, ext, raw,
    etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 20) + '"',
    gz: null, br: null,
  };
  if (COMPRESSIBLE.has(ext) && raw.length > 1024) {
    entry.gz = zlib.gzipSync(raw, { level: 9 });
    entry.br = zlib.brotliCompressSync(raw, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length },
    });
  }
  fileCache.set(abs, entry);
  return entry;
}

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Метод не поддерживается');
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch (e) { throw new HttpError(400, 'Некорректный путь'); }
  if (rel.includes('\0')) throw new HttpError(400, 'Некорректный путь');
  if (rel.endsWith('/')) rel += 'index.html';
  const abs = path.normalize(path.join(PUBLIC_DIR, rel));
  if (abs !== PUBLIC_DIR && !abs.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(403, 'Доступ запрещён');

  let target = abs;
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    // SPA-фолбэк: любые «страницы» без расширения отдают index.html
    if (path.extname(rel)) throw new HttpError(404, 'Не найдено');
    target = path.join(PUBLIC_DIR, 'index.html');
    if (!fs.existsSync(target)) throw new HttpError(404, 'public/index.html не найден');
  }
  const f = loadFile(target);
  const isHtml = f.ext === '.html';
  const headers = {
    'Content-Type': MIME[f.ext] || 'application/octet-stream',
    'ETag': f.etag,
    'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Accept-Encoding',
  };
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, headers); return res.end(); }

  const ae = String(req.headers['accept-encoding'] || '');
  let body = f.raw;
  if (f.br && /\bbr\b/.test(ae)) { body = f.br; headers['Content-Encoding'] = 'br'; }
  else if (f.gz && /\bgzip\b/.test(ae)) { body = f.gz; headers['Content-Encoding'] = 'gzip'; }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  res.end(body);
}

/* ---------------- сервер ---------------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true, lobbies: lobbies.size, uptime: Math.round(process.uptime()) });
    if (limited(clientIp(req))) throw new HttpError(429, 'Слишком много запросов, подождите минуту');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (!(e instanceof HttpError)) console.error(e);
    if (res.headersSent) return res.end();
    if (req.url && req.url.startsWith('/api/')) {
      cors(res);
      return sendJson(res, status, { error: e instanceof HttpError ? e.message : 'Ошибка сервера' });
    }
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(e instanceof HttpError ? e.message : 'Ошибка сервера');
  }
});

server.keepAliveTimeout = 65_000; // больше, чем у прокси Render
server.headersTimeout = 66_000;

server.listen(PORT, HOST, () => {
  console.log(`PepeUpz слушает http://${HOST}:${PORT}`);
  // прогреваем кэш сжатия, чтобы первый игрок не ждал
  try { loadFile(path.join(PUBLIC_DIR, 'index.html')); console.log('index.html закэширован и сжат'); }
  catch (e) { console.error('Не удалось прогреть index.html:', e.message); }
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(sig + ' — выключаюсь');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
