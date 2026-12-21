import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import os from 'node:os';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
const IS_WIN = process.platform === 'win32';
// Where runtime state lives: existing checkout keeps ./data, global npm install uses ~/.cmdc-web
const LOCAL_DATA_DIR = path.join(__dirname, 'data');
const STATE_DIR = process.env.CMDC_WEB_HOME || (fs.existsSync(LOCAL_DATA_DIR) ? __dirname : path.join(HOME, '.cmdc-web'));
try { fs.mkdirSync(STATE_DIR, { recursive: true }); } catch {}

// --- .env loader (no dependencies; process env wins over .env) ---
const ENV_FROM_FILE = new Set();
const ENV_FILE = path.join(STATE_DIR, '.env');
(function loadDotEnv() {
  try {
    if (!fs.existsSync(ENV_FILE)) return;
    const lines = fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      if (process.env[key] === undefined) { process.env[key] = val; ENV_FROM_FILE.add(key); }
    }
  } catch {}
})();

const DATA_DIR = path.join(STATE_DIR, 'data');
const CHATS_DIR = path.join(DATA_DIR, 'chats');
const TRASH_DIR = path.join(DATA_DIR, 'trash');
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
let WEB_VERSION = '0.0.0';
try { WEB_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || '0.0.0'; } catch {}
const OPEN_ON_START = process.argv.includes('--open') || process.env.CMDC_WEB_OPEN === '1';
const NO_UPDATE_CHECK = process.env.CMDC_WEB_NO_UPDATE_CHECK === '1' || process.argv.includes('--no-update-check');
const UPDATE_URL = process.env.CMDC_WEB_UPDATE_URL || 'https://registry.npmjs.org/cmdc-web/latest';
let LATEST_VERSION = null;

fs.mkdirSync(CHATS_DIR, { recursive: true });
fs.mkdirSync(TRASH_DIR, { recursive: true });

// --- auth token (CMDC_WEB_TOKEN from env/.env; generated into .env if missing) ---
let TOKEN = process.env.CMDC_WEB_TOKEN || '';
let TOKEN_SOURCE = '';
if (TOKEN) TOKEN_SOURCE = ENV_FROM_FILE.has('CMDC_WEB_TOKEN') ? '.env' : 'env';
if (!TOKEN) {
  TOKEN = crypto.randomBytes(18).toString('base64url');
  TOKEN_SOURCE = 'generated (.env)';
  try {
    const prev = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8').replace(/\r?\n*$/, '\n') : '';
    const next = /^CMDC_WEB_TOKEN=/m.test(prev)
      ? prev.replace(/^CMDC_WEB_TOKEN=.*$/m, 'CMDC_WEB_TOKEN=' + TOKEN)
      : prev + 'CMDC_WEB_TOKEN=' + TOKEN + '\n';
    fs.writeFileSync(ENV_FILE, next, { mode: 0o600 });
  } catch {}
}

// --- locate cmdc entry script ---
function resolveCmdcEntry() {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    process.env.CMDC_ENTRY,
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'command-code', 'dist', 'index.mjs'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'command-code', 'dist', 'index.mjs'),
    path.join(HOME, '.nvm', 'versions', 'node', process.version, 'lib', 'node_modules', 'command-code', 'dist', 'index.mjs'),
    '/usr/local/lib/node_modules/command-code/dist/index.mjs',
    '/usr/lib/node_modules/command-code/dist/index.mjs',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}
const CMDC_ENTRY = resolveCmdcEntry();
if (!CMDC_ENTRY) {
  console.error('cmdc entry not found (set CMDC_ENTRY to .../command-code/dist/index.mjs)');
  process.exit(1);
}

// --- chat storage helpers ---
function chatDir(id) { return path.join(CHATS_DIR, id); }
function metaPath(id) { return path.join(chatDir(id), 'meta.json'); }
function eventsPath(id) { return path.join(chatDir(id), 'events.ndjson'); }
function validId(id) { return /^[a-z0-9-]{6,64}$/i.test(id); }

function loadMeta(id) {
  try { return JSON.parse(fs.readFileSync(metaPath(id), 'utf8')); } catch { return null; }
}
function saveMeta(meta) {
  meta.updatedAt = Date.now();
  fs.writeFileSync(metaPath(meta.id), JSON.stringify(meta, null, 2));
}
function appendRecord(id, rec) {
  fs.appendFileSync(eventsPath(id), JSON.stringify(rec) + '\n');
}
function readRecords(id, since = 0) {
  try {
    const lines = fs.readFileSync(eventsPath(id), 'utf8').split('\n').filter(Boolean);
    const out = [];
    for (let i = since; i < lines.length; i++) {
      try { out.push(JSON.parse(lines[i])); } catch {}
    }
    return { records: out, total: lines.length };
  } catch {
    return { records: [], total: 0 };
  }
}
function listDrives() {
  const drives = [];
  if (!IS_WIN) return [{ name: '/', path: '/' }];
  for (let i = 65; i <= 90; i++) {
    const p = String.fromCharCode(i) + ':\\';
    try { if (fs.existsSync(p)) drives.push({ name: p, path: p }); } catch {}
  }
  return drives;
}
const COMPRESSIBLE_RE = /^(text\/|application\/(json|javascript|manifest\+json|xml)|image\/svg\+xml)/i;
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
};
function applySecurityHeaders(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
}
function acceptsGzip(req) {
  return /\bgzip\b/.test(String((req && req.headers && req.headers['accept-encoding']) || ''));
}
function sendBody(req, res, code, headers, body, compressible) {
  const h = { ...headers };
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  if (compressible && buf.length >= 1024 && acceptsGzip(req)) {
    buf = zlib.gzipSync(buf, { level: 6 });
    h['Content-Encoding'] = 'gzip';
  }
  if (compressible) h['Vary'] = 'Accept-Encoding';
  h['Content-Length'] = buf.length;
  res.writeHead(code, h);
  res.end(buf);
}
function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  sendBody(res._req || null, res, code, { 'Content-Type': 'application/json; charset=utf-8' }, body, true);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 30_000_000) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    const value = part.slice(i + 1).trim();
    try { return decodeURIComponent(value); } catch { return value; }
  }
  return '';
}
function authed(req) {
  const t = req.headers['x-auth-token'] || getCookie(req, 'cmdc_web_session') || '';
  return !!t && t === TOKEN;
}
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const o = new URL(String(origin));
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    return !!host && o.host.toLowerCase() === host;
  } catch { return false; }
}
function isHttpsRequest(req) {
  if (req.socket && req.socket.encrypted) return true;
  const xfp = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return xfp === 'https';
}
function sessionCookieHeader(req, value, maxAge) {
  const parts = ['cmdc_web_session=' + value, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (maxAge != null) parts.push('Max-Age=' + maxAge);
  if (isHttpsRequest(req)) parts.push('Secure');
  return parts.join('; ');
}
function ensureSessionCookie(req, res) {
  if (req.headers['x-auth-token'] !== TOKEN) return;
  if (getCookie(req, 'cmdc_web_session') === TOKEN) return;
  res.setHeader('Set-Cookie', sessionCookieHeader(req, encodeURIComponent(TOKEN)));
}
const AUTH_FAIL_LIMIT = Math.max(1, Number(process.env.CMDC_AUTH_FAIL_LIMIT) || 30);
const AUTH_FAIL_WINDOW_MS = Math.max(1000, Number(process.env.CMDC_AUTH_FAIL_WINDOW_MS) || 60 * 1000);
const authFailures = new Map();
function clientIp(req) {
  return String((req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/, '');
}
function authBlockSeconds(req) {
  const ip = clientIp(req);
  const e = authFailures.get(ip);
  const now = Date.now();
  if (!e) return 0;
  if (e.blockedUntil) {
    if (now < e.blockedUntil) return Math.max(1, Math.ceil((e.blockedUntil - now) / 1000));
    authFailures.delete(ip);
    return 0;
  }
  if (now - e.firstAt > AUTH_FAIL_WINDOW_MS) { authFailures.delete(ip); return 0; }
  return 0;
}
function recordAuthFailure(req) {
  const ip = clientIp(req);
  const now = Date.now();
  let e = authFailures.get(ip);
  if (!e || e.blockedUntil || now - e.firstAt > AUTH_FAIL_WINDOW_MS) e = { count: 0, firstAt: now, blockedUntil: 0 };
  e.count++;
  if (e.count >= AUTH_FAIL_LIMIT) e.blockedUntil = now + AUTH_FAIL_WINDOW_MS;
  authFailures.set(ip, e);
  if (authFailures.size > 5000) {
    for (const [k, v] of authFailures) {
      if ((v.blockedUntil ? v.blockedUntil : v.firstAt + AUTH_FAIL_WINDOW_MS) <= now) authFailures.delete(k);
    }
  }
}
function clearAuthFailures(req) {
  const ip = clientIp(req);
  if (authFailures.has(ip)) authFailures.delete(ip);
}
function findChatBySession(sessionId) {
  try {
    for (const id of fs.readdirSync(CHATS_DIR).filter(validId)) {
      const m = loadMeta(id);
      if (m && m.acpSessionId === sessionId) return m;
    }
  } catch {}
  return null;
}

// --- transcript sync (messages sent from TUI / other clients) ---
const transcriptPathCache = new Map(); // sessionId -> { path, at }
function findSessionFile(sessionId) {
  if (!sessionId) return null;
  const cached = transcriptPathCache.get(sessionId);
  if (cached && Date.now() - cached.at < 15000) return cached.path;
  let found = null;
  const root = path.join(HOME, '.commandcode', 'projects');
  if (fs.existsSync(root)) {
    const target = sessionId + '.jsonl';
    const stack = [root];
    let guard = 0;
    while (stack.length && guard++ < 2000) {
      const dir = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.name === target) { found = p; break; }
      }
      if (found) break;
    }
  }
  transcriptPathCache.set(sessionId, { path: found, at: Date.now() });
  return found;
}
function isTranscriptUserText(e) {
  if (!e || e.type !== 'message' || !e.message || e.message.role !== 'user') return false;
  if (e.message.meta && e.message.meta.isMeta) return false;
  const content = Array.isArray(e.message.content) ? e.message.content : [];
  if (content.some((b) => b && b.type === 'tool_result')) return false;
  return content.some((b) => b && b.type === 'text' && b.text);
}
function transcriptUserText(e) {
  const content = Array.isArray(e.message.content) ? e.message.content : [];
  return content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n').trim();
}
function existingUserTexts(chatId) {
  const out = [];
  let lines = [];
  try { lines = fs.readFileSync(eventsPath(chatId), 'utf8').split('\n').filter(Boolean); } catch {}
  for (const line of lines) {
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r.kind === 'user') out.push(String(r.text || '').trim());
  }
  return out;
}
function extractToolResultText(b) {
  const text = typeof b.content === 'string' ? b.content
    : Array.isArray(b.content) ? b.content.map((c) => (c && c.type === 'text' ? c.text || '' : (c && c.content ? JSON.stringify(c.content) : ''))).join('\n')
    : (b.content ? JSON.stringify(b.content) : '');
  return stripAnsi(text);
}
const transcriptSyncState = new Map(); // chatId -> { path, byteOffset, lineCount, size, mtimeMs }
async function syncChatTranscript(meta) {
  if (!meta || !meta.acpSessionId) return;
  if (promptByChat.has(meta.id)) return;
  const tp = findSessionFile(meta.acpSessionId);
  if (!tp) return;
  let stat;
  try { stat = fs.statSync(tp); } catch { transcriptPathCache.delete(meta.acpSessionId); transcriptSyncState.delete(meta.id); return; }
  const prev = transcriptSyncState.get(meta.id);
  if (prev && prev.path === tp && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs && meta.syncLine === prev.lineCount) return;
  const useTail = !!(prev && prev.path === tp && prev.lineCount === meta.syncLine && stat.size > prev.byteOffset);
  let lines = [];
  let lineCount = 0;
  let byteOffset = 0;
  let offset = null;
  if (useTail) {
    const len = stat.size - prev.byteOffset;
    const buf = Buffer.alloc(len);
    let fd;
    try {
      fd = fs.openSync(tp, 'r');
      fs.readSync(fd, buf, 0, len, prev.byteOffset);
    } catch { return; }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) {
      transcriptSyncState.set(meta.id, { ...prev, size: stat.size, mtimeMs: stat.mtimeMs });
      return;
    }
    const chunk = buf.subarray(0, lastNl + 1);
    lines = chunk.toString('utf8').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    lineCount = prev.lineCount + lines.length;
    byteOffset = prev.byteOffset + chunk.length;
    offset = 0;
  } else {
    let buf;
    try { buf = fs.readFileSync(tp); } catch { return; }
    const lastNl = buf.lastIndexOf(0x0a);
    const complete = lastNl >= 0 ? buf.subarray(0, lastNl + 1) : Buffer.alloc(0);
    lines = complete.toString('utf8').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    lineCount = lines.length;
    byteOffset = complete.length;
    offset = meta.syncLine;
    if (offset == null || offset > lineCount) {
      const evUsers = existingUserTexts(meta.id);
      const trUsers = [];
      for (let i = 0; i < lines.length; i++) {
        let e; try { e = JSON.parse(lines[i]); } catch { continue; }
        if (isTranscriptUserText(e)) trUsers.push({ idx: i, text: transcriptUserText(e) });
      }
      let k = 0;
      while (k < evUsers.length && k < trUsers.length && evUsers[k] === trUsers[k].text) k++;
      offset = k < trUsers.length ? trUsers[k].idx : lineCount;
    }
  }
  const state = { path: tp, byteOffset, lineCount, size: stat.size, mtimeMs: stat.mtimeMs };
  if (offset >= lineCount) {
    meta.syncLine = lineCount;
    saveMeta(meta);
    transcriptSyncState.set(meta.id, state);
    return;
  }
  const newLines = lines.slice(offset);
  let appended = false;
  const recOut = (r) => { appendRecord(meta.id, r); appended = true; };
  let turnOpen = false;
  const usage = { in: 0, out: 0, cache: 0 };
  let textAcc = '';
  const closeTurn = () => {
    if (!turnOpen) return;
    recOut({ ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_end', turnNumber: 1, hadToolCalls: false } } });
    recOut({ ts: Date.now(), kind: 'cmdc', payload: { type: 'result', subtype: 'success', stopReason: 'end_turn', usage: { inputTokens: usage.in, outputTokens: usage.out, cacheReadTokens: usage.cache, cacheWriteTokens: 0 }, durationMs: 0, finalText: textAcc } });
    turnOpen = false;
    usage.in = 0; usage.out = 0; usage.cache = 0; textAcc = '';
  };
  for (const line of newLines) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (!e || e.type !== 'message' || !e.message) continue;
    const m = e.message;
    const content = Array.isArray(m.content) ? m.content : [];
    if (m.role === 'user') {
      if (content.some((b) => b && b.type === 'tool_result')) {
        for (const b of content) {
          if (!b || b.type !== 'tool_result' || !b.tool_use_id) continue;
          const txt = extractToolResultText(b) + (b.is_error ? '\n[error]' : '');
          recOut({ ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'tool_running', toolCallId: b.tool_use_id, toolName: 'tool', description: null } } });
          recOut({ ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'tool_completed', toolCallId: b.tool_use_id, toolName: 'tool', result: [{ type: 'text', text: txt }], deferred: false } } });
        }
      } else if (!(m.meta && m.meta.isMeta)) {
        const txt = transcriptUserText(e);
        if (txt) {
          closeTurn();
          recOut({ ts: Date.now(), kind: 'user', text: txt });
          meta.lastPreview = txt.slice(0, 140);
          meta.lastAt = Date.now();
        }
      }
    } else if (m.role === 'assistant') {
      if (!turnOpen) {
        recOut({ ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_start', turnNumber: 1 } } });
        turnOpen = true;
      }
      for (const b of content) {
        if (!b) continue;
        if (b.type === 'thinking' && b.thinking) {
          recOut({ ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'thinking_delta', delta: b.thinking } } });
        } else if (b.type === 'text' && b.text) {
          recOut({ ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'text_delta', delta: b.text } } });
          textAcc += (textAcc ? '\n\n' : '') + b.text;
        } else if (b.type === 'tool_use' && b.id) {
          recOut({ ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'tool_queued', toolCallId: b.id, toolName: b.name || 'tool', input: b.input || {} } } });
        }
      }
      if (e.usage) {
        usage.in += e.usage.inputTokens || 0;
        usage.out += e.usage.outputTokens || 0;
        usage.cache += e.usage.cacheReadTokens || 0;
      }
    }
  }
  closeTurn();
  meta.syncLine = lineCount;
  if (appended) meta.updatedAt = Date.now();
  saveMeta(meta);
  transcriptSyncState.set(meta.id, state);
}
async function tickTranscriptSync() {
  let ids = [];
  try { ids = fs.readdirSync(CHATS_DIR).filter(validId); } catch { return; }
  for (const id of ids) {
    if (promptByChat.has(id)) continue;
    const meta = loadMeta(id);
    if (!meta || !meta.acpSessionId) continue;
    try { await syncChatTranscript(meta); } catch {}
  }
}

// --- projects ---
const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
function loadProjects() {
  try { const a = JSON.parse(fs.readFileSync(PROJECTS_FILE, 'utf8')); return Array.isArray(a) ? a : []; } catch { return []; }
}
function saveProjects(list) {
  fs.writeFileSync(PROJECTS_FILE, JSON.stringify(list, null, 2));
}
function samePath(a, b) {
  const ra = path.resolve(a), rb = path.resolve(b);
  return IS_WIN ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}
function findOrCreateProject(dir, name) {
  const list = loadProjects();
  let p = list.find((x) => samePath(x.path, dir));
  if (p) return p;
  p = { id: crypto.randomUUID(), name: String(name || '').trim() || path.basename(path.resolve(dir).replace(/[\\/]+$/, '')) || path.resolve(dir), path: path.resolve(dir), createdAt: Date.now() };
  list.push(p);
  saveProjects(list);
  return p;
}
function assignProjectsToChats() {
  try {
    for (const id of fs.readdirSync(CHATS_DIR).filter(validId)) {
      const m = loadMeta(id);
      if (!m) continue;
      if (!m.projectId || !loadProjects().some((p) => p.id === m.projectId)) {
        const proj = findOrCreateProject(m.cwd);
        m.projectId = proj.id;
        saveMeta(m);
      }
    }
  } catch {}
}

// --- hosts (hub) ---
const HOSTS_FILE = path.join(DATA_DIR, 'hosts.json');
function loadExtraHosts() {
  try { const a = JSON.parse(fs.readFileSync(HOSTS_FILE, 'utf8')); return Array.isArray(a) ? a : []; } catch { return []; }
}
function saveExtraHosts(list) {
  fs.writeFileSync(HOSTS_FILE, JSON.stringify(list, null, 2));
}
function localHost() {
  return { id: 'local', name: 'This PC', url: 'http://127.0.0.1:' + PORT, token: TOKEN, local: true };
}
function allHosts() {
  return [localHost(), ...loadExtraHosts().map((h) => ({ ...h, local: false }))];
}
function hostPublic(h) {
  return { id: h.id, name: h.name, url: h.url, local: !!h.local };
}
async function pingHost(h) {
  if (h.local) return true;
  try {
    const r = await fetch(h.url.replace(/\/+$/, '') + '/api/chats', { headers: { 'X-Auth-Token': h.token }, signal: AbortSignal.timeout(2500) });
    return r.ok;
  } catch { return false; }
}
async function proxyToHost(host, restPath, req, res, url) {
  const target = host.url.replace(/\/+$/, '') + restPath + (url.search || '');
  const headers = { 'X-Auth-Token': host.token || '' };
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
  // Abort upstream only while waiting for headers or when the browser disconnects.
  // A long-lived AbortSignal.timeout used to fire mid-stream and surface as an
  // uncaught DOMException TimeoutError in the console.
  const ac = new AbortController();
  let timedOut = false;
  const headerTimeoutMs = (() => {
    const n = Number(process.env.CMDC_PROXY_HEADER_TIMEOUT_MS);
    return Number.isFinite(n) && n >= 100 ? n : 15000;
  })();
  const timer = setTimeout(() => { timedOut = true; try { ac.abort(); } catch {} }, headerTimeoutMs);
  const onClose = () => { if (!res.writableEnded) { try { ac.abort(); } catch {} } };
  res.on('close', onClose);
  const init = { method: req.method, headers, signal: ac.signal };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = req;
    init.duplex = 'half';
  }
  let upstream;
  try {
    upstream = await fetch(target, init);
  } catch (e) {
    clearTimeout(timer);
    res.off('close', onClose);
    if (res.writableEnded || res.destroyed) return;
    const msg = timedOut ? 'timed out after ' + Math.round(headerTimeoutMs / 1000) + 's' : (e.message || String(e));
    return json(res, 502, { error: 'server "' + host.name + '" is unreachable: ' + msg });
  }
  clearTimeout(timer);
  const hdrs = { 'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' };
  res.writeHead(upstream.status, hdrs);
  if (!upstream.body) { res.end(); res.off('close', onClose); return; }
  try {
    const body = Readable.fromWeb(upstream.body);
    body.on('error', () => { try { res.end(); } catch {} });
    res.on('finish', () => res.off('close', onClose));
    body.pipe(res);
  } catch (e) {
    try { res.end(); } catch {}
  }
}

// --- models list ---
let modelsCache = { at: 0, data: null };
function loadCatalogMeta() {
  const map = new Map();
  const root = path.join(HOME, '.commandcode', 'cache', 'model-catalog');
  if (!fs.existsSync(root)) return map;
  const stack = [root];
  let guard = 0;
  const files = [];
  while (stack.length && guard++ < 200) {
    const dir = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.endsWith('.json')) files.push(p);
    }
  }
  files.sort((a, b) => { try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch { return 0; } });
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    const data = j && j.body && Array.isArray(j.body.data) ? j.body.data : null;
    if (!data) continue;
    for (const m of data) {
      if (!m || !m.id) continue;
      const meta = {
        name: (m.display && m.display.label) || m.name || m.id,
        desc: (m.display && m.display.description) || '',
        group: (m.display && m.display.group) || m.category || '',
        badge: m.display && m.display.badge ? m.display.badge : null,
        contextLength: m.context_length ?? null,
        maxOutputTokens: m.maxOutputTokens ?? null,
        modalities: Array.isArray(m.inputModalities) ? m.inputModalities : null,
        pricing: m.pricing || null,
        reasoningEfforts: Array.isArray(m.reasoningEfforts) ? m.reasoningEfforts : null,
        minimumPlan: m.minimumPlan || null,
        zdr: !!m.zdr,
        notice: (m.display && m.display.notice) || null,
        order: (m.display && typeof m.display.order === 'number') ? m.display.order : null,
      };
      const keyOf = (s) => String(s || '').toLowerCase();
      map.set(keyOf(m.id), meta);
      if (Array.isArray(m.aliases)) for (const al of m.aliases) if (!map.has(keyOf(al))) map.set(keyOf(al), meta);
      const short = keyOf(String(m.id).split('/').pop());
      if (short && !map.has(short)) map.set(short, meta);
    }
    break; // newest catalog is enough
  }
  return map;
}
function defaultModel() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(HOME, '.commandcode', 'config.json'), 'utf8'));
    return cfg.model || null;
  } catch { return null; }
}
function loadModels(force = false) {
  if (!force && modelsCache.data && Date.now() - modelsCache.at < 10 * 60 * 1000) return modelsCache.data;
  let out = '';
  try {
    out = execFileSync(process.execPath, [CMDC_ENTRY, '--no-auto-update', '--list-models'], { encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env } });
  } catch (e) {
    out = String(e.stdout || '') + String(e.stderr || '');
  }
  const catalog = loadCatalogMeta();
  const models = [];
  let group = 'Other';
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const m = line.match(/^(\S+)\s{2,}(.+)$/);
    if (m && !m[1].endsWith(':') && (m[1].includes('/') || /^(claude|gpt|gemini|grok|o[0-9])/i.test(m[1]))) {
      const id = m[1];
      const meta = catalog.get(id.toLowerCase()) || catalog.get(id.split('/').pop().toLowerCase());
      models.push({
        id,
        name: (meta && meta.name) || id,
        desc: m[2].trim() || (meta && meta.desc) || '',
        group: (meta && meta.group) || group,
        badge: meta ? meta.badge : null,
        contextLength: meta ? meta.contextLength : null,
        maxOutputTokens: meta ? meta.maxOutputTokens : null,
        modalities: meta ? meta.modalities : null,
        pricing: meta ? meta.pricing : null,
        reasoningEfforts: meta ? meta.reasoningEfforts : null,
        minimumPlan: meta ? meta.minimumPlan : null,
        zdr: meta ? meta.zdr : false,
        notice: meta ? meta.notice : null,
      });
      continue;
    }
    const t = line.trim();
    if (t.length < 40 && /^[A-Z][A-Za-z0-9 &/-]*$/.test(t) && !/^(Available|Pass|Docs|Decision)/.test(t)) group = t;
  }
  const data = { models, defaultModel: defaultModel(), count: models.length, efforts: ['off', 'low', 'medium', 'high', 'max'] };
  modelsCache = { at: Date.now(), data };
  return data;
}

function configEffortValues(configOptions) {
  if (!Array.isArray(configOptions) || !configOptions.length) return null;
  const opt = configOptions.find((c) => c && c.id === 'effort');
  if (!opt) return [];
  const vals = Array.isArray(opt.options) ? opt.options.map((o) => (o && o.value != null ? String(o.value) : '')).filter(Boolean)
    : (Array.isArray(opt.values) ? opt.values.map(String) : []);
  return vals;
}

function modelEffortValues(modelId) {
  const id = String(modelId || '').trim() || defaultModel() || '';
  if (!id) return null;
  try {
    const cached = modelsCache.data && Array.isArray(modelsCache.data.models) ? modelsCache.data.models : null;
    if (cached) {
      const found = cached.find((m) => String(m.id || '').toLowerCase() === id.toLowerCase());
      if (found) return Array.isArray(found.reasoningEfforts) ? found.reasoningEfforts.map(String) : [];
    }
    const catalog = loadCatalogMeta();
    const meta = catalog.get(id.toLowerCase()) || catalog.get(id.split('/').pop().toLowerCase());
    if (meta) return Array.isArray(meta.reasoningEfforts) ? meta.reasoningEfforts.map(String) : [];
  } catch {}
  return null;
}

// --- ACP client (one process per project directory) ---
const MODE_MAP = { yolo: 'bypass', 'accept-edits': 'auto-accept', 'dont-ask': 'dont-ask', plan: 'plan', default: 'default' };
const MODE_REVERSE = { bypass: 'yolo', 'auto-accept': 'accept-edits', 'dont-ask': 'dont-ask', plan: 'plan', default: 'default' };

class AcpClient {
  constructor(cwd, key) {
    this.cwd = cwd;
    this.key = key;
    this.proc = null;
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.ready = null;
    this.lastActivity = Date.now();
    this.onNotification = () => {};
    this.onRequest = () => {};
    this.onExit = () => {};
  }
  isAlive() { return !!(this.proc && this.proc.exitCode === null); }
  async ensure() {
    if (this.isAlive() && this.ready) {
      try { await this.ready; this.lastActivity = Date.now(); return; }
      catch (e) {
        try { this.proc.kill(); } catch {}
        this.proc = null; this.ready = null;
        throw e;
      }
    }
    this.start();
    await this.ready;
    this.lastActivity = Date.now();
  }
  start() {
    const proc = spawn(process.execPath, [CMDC_ENTRY, '--no-auto-update', 'acp'], {
      cwd: this.cwd,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    this.buf = '';
    this.nextId = 1;
    this.lastActivity = Date.now();
    this.pending = new Map();
    proc.stdin.on('error', () => {});
    let stderrTail = '';
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (c) => { stderrTail = (stderrTail + c).slice(-4000); });
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (line) this.handleLine(line);
      }
    });
    proc.on('exit', (code) => {
      if (this.proc === proc) {
        this.proc = null;
        this.ready = null;
        for (const { reject } of this.pending.values()) reject(new Error('ACP process exited' + (stderrTail ? ': ' + stderrTail.trim().slice(-300) : '')));
        this.pending = new Map();
        this.onExit(code);
      }
    });
    proc.on('error', () => {});
    this.ready = this.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'cmdc-web', version: '2.0.0' },
    });
  }
  write(obj) {
    this.lastActivity = Date.now();
    try { this.proc.stdin.write(JSON.stringify(obj) + '\n'); } catch {}
  }
  notify(method, params) { this.write({ jsonrpc: '2.0', method, params }); }
  call(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.proc) return reject(new Error('ACP is not running'));
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }
  respond(id, result) { this.write({ jsonrpc: '2.0', id, result }); }
  respondError(id, code, message) { this.write({ jsonrpc: '2.0', id, error: { code, message } }); }
  async handleLine(line) {
    this.lastActivity = Date.now();
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && msg.method) {
      try {
        const result = await this.onRequest(msg.method, msg.params || {});
        if (result === undefined) this.respondError(msg.id, -32601, 'not supported: ' + msg.method);
        else this.respond(msg.id, result);
      } catch (e) {
        this.respondError(msg.id, -32603, e.message || String(e));
      }
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'ACP error'));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'session/update') this.onNotification('session/update', msg.params || {});
  }
}

const clients = new Map(); // cwdKey -> AcpClient
const ACP_IDLE_MS = (() => {
  const n = Number(process.env.CMDC_ACP_IDLE_MS);
  return Number.isFinite(n) && n >= 1000 ? n : 15 * 60 * 1000;
})();
const ACP_IDLE_CHECK_MS = Math.max(250, Math.min(30000, Math.floor(ACP_IDLE_MS / 2)));
function acpClientBusy(client) {
  for (const ctx of promptByChat.values()) if (ctx.client === client) return true;
  return false;
}
function tickAcpIdle() {
  const now = Date.now();
  for (const [key, c] of [...clients]) {
    if (!c.isAlive()) continue;
    if (now - c.lastActivity < ACP_IDLE_MS) continue;
    if (c.pending && c.pending.size) continue;
    if (acpClientBusy(c)) continue;
    clients.delete(key);
    for (const [sid, e] of [...sessionsById]) if (e.client === c) sessionsById.delete(sid);
    try { c.proc.stdin.end(); } catch {}
    try { c.proc.kill(); } catch {}
  }
}
function cwdKeyOf(cwd) {
  const r = path.resolve(cwd);
  return IS_WIN ? r.toLowerCase() : r;
}
function getClient(cwd) {
  const key = cwdKeyOf(cwd);
  let c = clients.get(key);
  if (!c) {
    c = new AcpClient(path.resolve(cwd), key);
    c.onNotification = (method, params) => handleSessionUpdate(c, method, params);
    c.onRequest = (method, params) => handleClientRequest(c, method, params);
    c.onExit = (code) => handleClientExit(c, code);
    clients.set(key, c);
  }
  return c;
}

// --- session state ---
// sessionsById: sessionId -> { chatId, client, modes, configOptions, commands, plan, usage, title }
const sessionsById = new Map();
const promptByChat = new Map(); // chatId -> ctx
const promptBySession = new Map(); // sessionId -> ctx
const pendingInteractions = new Map(); // id -> { chatId, ctx, options, resolve, resolved }

function ensureSessionEntry(sessionId, client) {
  let e = sessionsById.get(sessionId);
  if (!e) { e = { client, configOptions: [], modes: null, commands: [], plan: null, usage: null, title: null }; sessionsById.set(sessionId, e); }
  e.client = client;
  return e;
}

function handleClientExit(client, code) {
  if (clients.get(client.key) === client) clients.delete(client.key);
  for (const [sid, e] of [...sessionsById]) if (e.client === client) sessionsById.delete(sid);
  for (const ctx of [...promptByChat.values()]) {
    if (ctx.client === client) finishPrompt(ctx, null, new Error('ACP process exited (code ' + code + ')'));
  }
}

function rec(chatId, ctx, record) {
  appendRecord(chatId, record);
  if (ctx && ctx.streamOpen) { try { ctx.send(record); } catch {} }
}

// Terminals emit ANSI color/control sequences; the UI renders text, not a terminal.
// PowerShell on Windows dumps stderr as CLIXML with _xHHHH_ escapes (keep the readable lines).
function stripAnsi(s) {
  let t = String(s ?? '');
  if (t.includes('#< CLIXML')) {
    t = t.replace(/#< CLIXML\s*([\s\S]*)$/, (m, xml) => {
      const lines = [];
      xml.replace(/<S\b[^>]*>([\s\S]*?)<\/S>/g, (x, body) => {
        let b = body.replace(/_x([0-9A-Fa-f]{4})_/g, (y, h) => String.fromCharCode(parseInt(h, 16)));
        b = b.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
        lines.push(stripAnsi(b));
        return '';
      });
      if (!lines.length) return '';
      return lines.join('').replace(/\n{2,}/g, '\n').replace(/#< \/?CLIXML[^\n]*/g, '');
    });
  } else {
    t = t.replace(/_x([0-9A-Fa-f]{4})_/g, (y, h) => String.fromCharCode(parseInt(h, 16)));
  }
  return t
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-Z\\-_]/g, '')
    .replace(/\r\n?/g, '\n');
}
function toolResultText(u) {
  if (u.rawOutput !== undefined && u.rawOutput !== null) {
    if (typeof u.rawOutput === 'string') return stripAnsi(u.rawOutput);
    try { return stripAnsi(JSON.stringify(u.rawOutput, null, 2)); } catch {}
  }
  if (Array.isArray(u.content)) {
    return stripAnsi(u.content.map((c) => {
      if (c && c.type === 'content' && c.content) {
        if (typeof c.content.text === 'string') return c.content.text;
        return JSON.stringify(c.content);
      }
      if (c && typeof c.text === 'string') return c.text;
      return JSON.stringify(c);
    }).join('\n'));
  }
  if (u.content && typeof u.content === 'object') return JSON.stringify(u.content);
  return '';
}

function extractDiffs(u) {
  const out = [];
  if (Array.isArray(u.content)) {
    for (const c of u.content) {
      if (c && c.type === 'diff' && c.path) out.push({ path: c.path, oldText: c.oldText ?? null, newText: c.newText ?? '' });
    }
  }
  return out;
}

function emitToolUpdate(ctx, u) {
  const id = u.toolCallId;
  if (!id) return;
  let t = ctx.tools.get(id);
  const diffs = extractDiffs(u);
  if (!t) {
    t = { name: u.title || u.kind || 'tool', running: false, done: false, kind: u.kind || null, locations: u.locations || null, diffs: diffs };
    ctx.tools.set(id, t);
    rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'tool_queued', toolCallId: id, toolName: t.name, input: u.rawInput || {}, diffs: diffs.length ? diffs : undefined } } });
  } else if (diffs.length) {
    t.diffs = diffs;
    rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'tool_diffs', toolCallId: id, diffs } } });
  }
  const status = u.status;
  if (!t.running && (status === 'in_progress' || status === 'completed' || status === 'failed')) {
    t.running = true;
    rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'tool_running', toolCallId: id, toolName: t.name, description: null } } });
  }
  if (!t.done && (status === 'completed' || status === 'failed')) {
    t.done = true;
    let text = toolResultText(u);
    if (status === 'failed') text = (text ? text + '\n' : '') + '[failed]';
    rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'tool_completed', toolCallId: id, toolName: t.name, result: [{ type: 'text', text }], deferred: false, diffs: t.diffs && t.diffs.length ? t.diffs : undefined } } });
  }
}

function handleSessionUpdate(client, method, params) {
  if (method !== 'session/update') return;
  const sessionId = params.sessionId;
  if (!sessionId) return;
  const u = params.update || {};
  const entry = ensureSessionEntry(sessionId, client);
  const ctx = promptBySession.get(sessionId);

  switch (u.sessionUpdate) {
    case 'available_commands_update': {
      entry.commands = Array.isArray(u.availableCommands) ? u.availableCommands : [];
      if (ctx) rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'commands', commands: entry.commands });
      break;
    }
    case 'config_option_update': {
      if (Array.isArray(u.configOptions) && u.configOptions.length) entry.configOptions = u.configOptions;
      break;
    }
    case 'current_mode_update': {
      if (entry.modes) entry.modes.currentModeId = u.currentModeId;
      const mapped = MODE_REVERSE[u.currentModeId];
      if (mapped) {
        const chatId = entry.chatId || ctx?.chatId;
        if (chatId) {
          const m = loadMeta(chatId);
          if (m && m.permissionMode !== mapped) { m.permissionMode = mapped; saveMeta(m); }
          if (ctx) rec(chatId, ctx, { ts: Date.now(), kind: 'mode', mode: mapped, acpMode: u.currentModeId });
        }
      }
      break;
    }
    case 'session_info_update': {
      if (u.title) {
        entry.title = u.title;
        const chatId = entry.chatId || ctx?.chatId;
        if (chatId) {
          const m = loadMeta(chatId);
          let renamed = false;
          if (m && m.nameAuto) { m.name = u.title; renamed = true; saveMeta(m); }
          const recTitle = { ts: Date.now(), kind: 'title', title: u.title, name: renamed ? u.title : null };
          if (ctx) rec(chatId, ctx, recTitle);
          else rec(chatId, null, recTitle);
        }
      }
      break;
    }
    case 'usage_update': {
      entry.usage = { used: u.used ?? null, size: u.size ?? null, cost: u.cost ?? null };
      if (ctx) rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'usage', used: u.used, size: u.size, cost: u.cost });
      break;
    }
    case 'plan': {
      entry.plan = Array.isArray(u.entries) ? u.entries : null;
      if (ctx) rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'plan', entries: entry.plan });
      break;
    }
    case 'user_message_chunk': {
      if (!ctx || !ctx.replay) break;
      const text = u.content && u.content.type === 'text' ? u.content.text : '';
      if (!text) break;
      if (ctx.replayHasAssistant) {
        rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_end', turnNumber: 1, hadToolCalls: ctx.tools.size > 0 } } });
        ctx.replayHasAssistant = false;
        ctx.tools = new Map();
      }
      rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'user', text });
      ctx.replayNeedTurn = true;
      break;
    }
    case 'agent_thought_chunk': {
      if (!ctx || !ctx.active) break;
      if (ctx.replay && ctx.replayNeedTurn) { ctx.replayNeedTurn = false; ctx.replayHasAssistant = true; rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_start', turnNumber: 1 } } }); }
      const text = u.content && u.content.type === 'text' ? u.content.text : '';
      if (text) rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'thinking_delta', delta: text } } });
      break;
    }
    case 'agent_message_chunk': {
      if (!ctx || !ctx.active) break;
      if (ctx.replay && ctx.replayNeedTurn) { ctx.replayNeedTurn = false; ctx.replayHasAssistant = true; rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_start', turnNumber: 1 } } }); }
      const text = u.content && u.content.type === 'text' ? u.content.text : '';
      if (text) {
        ctx.text += text;
        rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'text_delta', delta: text } } });
      }
      break;
    }
    case 'tool_call':
    case 'tool_call_update': {
      if (!ctx || !ctx.active) break;
      if (ctx.replay && ctx.replayNeedTurn) { ctx.replayNeedTurn = false; ctx.replayHasAssistant = true; rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_start', turnNumber: 1 } } }); }
      emitToolUpdate(ctx, u);
      break;
    }
    default:
      break;
  }
}

async function handleClientRequest(client, method, params) {
  if (method === 'session/request_permission') {
    const sessionId = params.sessionId;
    const ctx = promptBySession.get(sessionId) || null;
    let chatId = ctx?.chatId || sessionsById.get(sessionId)?.chatId || null;
    if (!chatId) {
      const m = findChatBySession(sessionId);
      chatId = m?.id || null;
    }
    if (!chatId) return { outcome: { outcome: 'cancelled' } };
    const iid = crypto.randomUUID();
    const options = (params.options || []).map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind }));
    const p = new Promise((resolve) => {
      pendingInteractions.set(iid, { chatId, ctx, options, resolve, resolved: false });
    });
    rec(chatId, ctx, { ts: Date.now(), kind: 'interaction', id: iid, toolCall: params.toolCall || {}, options });
    return p;
  }
  return undefined;
}

// --- session & settings ---
async function ensureSession(meta) {
  const client = getClient(meta.cwd);
  await client.ensure();
  if (meta.acpSessionId) {
    const existing = sessionsById.get(meta.acpSessionId);
    if (existing && existing.chatId === meta.id && existing.client === client && client.isAlive()) return { sessionId: meta.acpSessionId, client };
    try {
      const r = await client.call('session/resume', { sessionId: meta.acpSessionId, cwd: meta.cwd, mcpServers: [] });
      const e = ensureSessionEntry(meta.acpSessionId, client);
      e.chatId = meta.id;
      if (r?.modes) e.modes = r.modes;
      if (r?.configOptions && r.configOptions.length) e.configOptions = r.configOptions;
      return { sessionId: meta.acpSessionId, client };
    } catch {
      meta.acpSessionId = null;
    }
  }
  const r = await client.call('session/new', { cwd: meta.cwd, mcpServers: [] });
  if (!r || !r.sessionId) throw new Error('failed to create a session');
  const sid = r.sessionId;
  const e = ensureSessionEntry(sid, client);
  e.chatId = meta.id;
  if (r.modes) e.modes = r.modes;
  if (r.configOptions && r.configOptions.length) e.configOptions = r.configOptions;
  meta.acpSessionId = sid;
  meta.sessionId = sid;
  saveMeta(meta);
  return { sessionId: sid, client };
}

function isSettlingError(e) {
  return /model switch is settling/i.test(String((e && e.message) || e || ''));
}
async function callWithSettleRetry(fn, tries = 30, delayMs = 150) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      lastErr = e;
      if (!isSettlingError(e)) throw e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}
const setupChains = new Map();
function queueSetup(chatId, fn) {
  const prev = setupChains.get(chatId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const guard = run.catch(() => {});
  setupChains.set(chatId, guard);
  guard.finally(() => { if (setupChains.get(chatId) === guard) setupChains.delete(chatId); });
  return run;
}

async function applySettings(meta, sessionId, client, warnings) {
  const warningsList = warnings || [];
  try {
    await callWithSettleRetry(() => client.call('session/set_mode', { sessionId, modeId: MODE_MAP[meta.permissionMode || 'default'] || 'default' }));
  } catch (e) { warningsList.push('mode: ' + e.message); }
  if (meta.model) {
    try {
      const rModel = await callWithSettleRetry(() => client.call('session/set_config_option', { sessionId, configId: 'model', value: meta.model }));
      const entry = sessionsById.get(sessionId);
      if (entry && rModel && Array.isArray(rModel.configOptions) && rModel.configOptions.length) entry.configOptions = rModel.configOptions;
    } catch (e) { warningsList.push('model: ' + e.message); }
  }
  if (meta.effort) {
    const entry = sessionsById.get(sessionId);
    const allowed = configEffortValues(entry && entry.configOptions) || modelEffortValues(meta.model);
    if (Array.isArray(allowed) && !allowed.includes(meta.effort)) {
      meta.effort = undefined;
      try { saveMeta(meta); } catch {}
    } else {
      try { await callWithSettleRetry(() => client.call('session/set_config_option', { sessionId, configId: 'effort', value: meta.effort })); }
      catch (e) {
        if (/Unknown effort/i.test(e.message || '')) {
          meta.effort = undefined;
          try { saveMeta(meta); } catch {}
        } else warningsList.push('effort: ' + e.message);
      }
    }
  }
  return warningsList;
}

// --- prompt lifecycle ---
function finishPrompt(ctx, result, err) {
  if (!ctx.active) return;
  ctx.active = false;
  if (promptByChat.get(ctx.chatId) === ctx) promptByChat.delete(ctx.chatId);
  if (promptBySession.get(ctx.sessionId) === ctx) promptBySession.delete(ctx.sessionId);
  for (const [iid, pi] of pendingInteractions) {
    if (pi.ctx === ctx && !pi.resolved) {
      pi.resolved = true;
      pi.resolve({ outcome: { outcome: 'cancelled' } });
      rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'interaction_resolved', id: iid, outcome: 'cancelled' });
      pendingInteractions.delete(iid);
    }
  }
  rec(ctx.chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_end', turnNumber: 1, hadToolCalls: ctx.tools.size > 0 } } });
  const stopReason = result?.stopReason || (err ? 'error' : 'end_turn');
  const u = result?.usage || {};
  rec(ctx.chatId, ctx, {
    ts: Date.now(),
    kind: 'cmdc',
    payload: {
      type: 'result',
      subtype: err ? 'error' : (stopReason === 'cancelled' ? 'cancelled' : 'success'),
      stopReason,
      usage: { inputTokens: u.inputTokens || 0, outputTokens: u.outputTokens || 0, cacheReadTokens: u.cachedReadTokens || 0, cacheWriteTokens: u.cachedWriteTokens || 0 },
      durationMs: Date.now() - ctx.startedAt,
      finalText: ctx.text,
      error: err ? String(err.message || err) : undefined,
    },
  });
  try { ctx.send({ ts: Date.now(), kind: 'done', exitCode: err ? 1 : 0 }); } catch {}
  ctx.streamOpen = false;
  try { ctx.res.end(); } catch {}
  const cur = loadMeta(ctx.chatId);
  if (cur) {
    if (cur.acpSessionId === ctx.sessionId) {
      const tp = findSessionFile(ctx.sessionId);
      if (tp) { try { cur.syncLine = fs.readFileSync(tp, 'utf8').split('\n').filter(Boolean).length; } catch {} }
    }
    saveMeta(cur);
  }
}

function buildPromptBlocks(meta, body) {
  const text = String(body.text || '').trim();
  const blocks = [];
  if (text) blocks.push({ type: 'text', text });
  for (const rel of new Set([...text.matchAll(/(?:^|\s)@([^\s@]+)/g)].map((m) => m[1]))) {
    try {
      const abs = path.resolve(meta.cwd, rel);
      if (!abs.startsWith(path.resolve(meta.cwd))) continue;
      if (fs.existsSync(abs)) blocks.push({ type: 'resource_link', uri: pathToFileURL(abs).href, name: rel });
    } catch {}
  }
  for (const img of Array.isArray(body.images) ? body.images.slice(0, 6) : []) {
    if (img && typeof img.data === 'string' && img.mimeType) blocks.push({ type: 'image', data: img.data, mimeType: img.mimeType });
  }
  for (const res of Array.isArray(body.resources) ? body.resources.slice(0, 10) : []) {
    if (res && typeof res.text === 'string') {
      blocks.push({ type: 'resource', resource: { uri: 'file:///' + encodeURIComponent(res.name || 'file'), mimeType: res.mimeType || 'text/plain', text: res.text } });
    }
  }
  return { blocks, text };
}

async function handleSend(req, res, chatId) {
  const meta = loadMeta(chatId);
  if (!meta) return json(res, 404, { error: 'chat not found' });
  if (promptByChat.has(chatId)) return json(res, 409, { error: 'the agent is already working in this chat' });
  let body;
  try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
  return await startSend(res, chatId, body, meta);
}

async function startSend(res, chatId, body, meta) {
  const { blocks, text } = buildPromptBlocks(meta, body);
  if (!blocks.length) return json(res, 400, { error: 'empty message' });
  if (!fs.existsSync(meta.cwd)) return json(res, 400, { error: 'project folder not found: ' + meta.cwd });

  let sessionId, client;
  const warnings = [];
  try {
    ({ sessionId, client } = await queueSetup(chatId, async () => {
      const r = await ensureSession(meta);
      await applySettings(meta, r.sessionId, r.client, warnings);
      return r;
    }));
  } catch (e) {
    return json(res, 502, { error: 'cmdc acp: ' + (e.message || String(e)) });
  }

  const attachments = [];
  const imagesIn = Array.isArray(body.images) ? body.images : [];
  if (imagesIn.length) {
    const uploadsDir = path.join(chatDir(chatId), 'uploads');
    try { fs.mkdirSync(uploadsDir, { recursive: true }); } catch {}
    for (const img of imagesIn) {
      if (!img || typeof img.data !== 'string' || !img.mimeType) continue;
      const mm = String(img.mimeType).match(/^image\/(png|jpe?g|webp|gif)$/i);
      const ext = mm ? mm[1].toLowerCase().replace('jpeg', 'jpg') : 'png';
      try {
        const file = crypto.randomUUID() + '.' + ext;
        const absFile = path.join(uploadsDir, file);
        fs.writeFileSync(absFile, Buffer.from(img.data, 'base64'));
        attachments.push({ kind: 'image', name: img.name || ('image.' + ext), mimeType: img.mimeType, file, path: absFile });
      } catch {}
    }
  }
  for (const r of Array.isArray(body.resources) ? body.resources : []) {
    attachments.push({ kind: 'resource', name: r.name || 'file' });
  }
  const userRec = { ts: Date.now(), kind: 'user', text, attachments: attachments.length ? attachments : undefined };
  appendRecord(chatId, userRec);
  meta.lastPreview = (text || attachments.map((a) => '[' + a.kind + '] ' + a.name).join(' ')).slice(0, 140);
  meta.lastAt = Date.now();
  saveMeta(meta);

  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  const send = (r) => { try { res.write(JSON.stringify(r) + '\n'); } catch {} };
  if (attachments.length) send({ ts: Date.now(), kind: 'user_attachments', ephemeral: true, attachments });
  const ctx = { chatId, sessionId, client, res, send, startedAt: Date.now(), text: '', tools: new Map(), active: true, streamOpen: true };
  promptByChat.set(chatId, ctx);
  promptBySession.set(sessionId, ctx);

  rec(chatId, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_start', turnNumber: 1 } } });
  for (const w of warnings) rec(chatId, ctx, { ts: Date.now(), kind: 'error', message: 'session setup: ' + w });

  callWithSettleRetry(() => client.call('session/prompt', { sessionId, prompt: blocks }))
    .then((result) => finishPrompt(ctx, result, null))
    .catch((err) => finishPrompt(ctx, null, err));
}

function readTranscriptLines(tp) {
  try {
    const raw = fs.readFileSync(tp, 'utf8').split('\n');
    if (raw.length && raw[raw.length - 1] === '') raw.pop();
    return raw;
  } catch { return null; }
}
function transcriptCutBeforePrompt(lines, promptNo) {
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    if (isTranscriptUserText(e)) {
      count++;
      if (count === promptNo) return i;
    }
  }
  return lines.length;
}
function cloneTranscriptPrefix(prefixLines, newId) {
  if (!prefixLines || !prefixLines.length) return [];
  let header;
  try { header = JSON.parse(prefixLines[0]); } catch { header = null; }
  const out = [];
  if (header && header.type === 'session') {
    header.id = newId;
    header.timestamp = new Date().toISOString();
    out.push(JSON.stringify(header));
  } else if (prefixLines[0]) {
    out.push(prefixLines[0]);
  }
  const idMap = new Map();
  for (let k = 1; k < prefixLines.length; k++) {
    let e; try { e = JSON.parse(prefixLines[k]); } catch { out.push(prefixLines[k]); continue; }
    if (e && typeof e === 'object' && typeof e.id === 'string') {
      const oldId = e.id;
      const newMsgId = crypto.randomBytes(4).toString('hex');
      idMap.set(oldId, newMsgId);
      e.id = newMsgId;
      if (e.parentId) e.parentId = idMap.get(e.parentId) || null;
      if (e.type === 'message' && e.message && e.message.meta && e.message.meta.messageId) e.message.meta.messageId = crypto.randomUUID();
    }
    out.push(JSON.stringify(e));
  }
  return out;
}

async function handleFork(req, res, chatId) {
  const orig = loadMeta(chatId);
  if (!orig) return json(res, 404, { error: 'chat not found' });
  if (promptByChat.has(chatId)) return json(res, 409, { error: 'the agent is still working' });
  let body = {};
  try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
  const userCount = Math.max(0, Math.floor(Number(body.userCount) || 0));

  let records = [];
  try {
    records = fs.readFileSync(eventsPath(chatId), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {}
  let users = 0, eventCut = records.length;
  if (userCount === 0) eventCut = 0;
  else {
    for (let i = 0; i < records.length; i++) {
      if (records[i].kind === 'user') { users++; if (users === userCount + 1) { eventCut = i; break; } }
    }
  }
  const outRecords = records.slice(0, eventCut);

  const newId = crypto.randomUUID();
  const newMeta = { ...orig, id: newId, createdAt: Date.now(), updatedAt: Date.now(), acpSessionId: null, sessionId: null, name: (orig.name || 'Chat') + ' (fork)', forkOf: chatId, forkUserCount: userCount, syncLine: 0 };
  const lastUser = [...outRecords].reverse().find((r) => r.kind === 'user');
  newMeta.lastPreview = lastUser ? String(lastUser.text || '').slice(0, 140) : '';
  newMeta.lastAt = Date.now();

  if (orig.acpSessionId && userCount > 0) {
    const tp = findSessionFile(orig.acpSessionId);
    if (tp) {
      const lines = readTranscriptLines(tp);
      if (lines && lines.length) {
        const cut = transcriptCutBeforePrompt(lines, userCount + 1);
        const prefix = lines.slice(0, cut);
        const cloned = cloneTranscriptPrefix(prefix, newId);
        if (cloned.length) {
          try {
            const dir = path.dirname(tp);
            const base = path.basename(tp, '.jsonl');
            fs.writeFileSync(path.join(dir, newId + '.jsonl'), cloned.join('\n') + '\n');
            try {
              let om = null;
              try { om = JSON.parse(fs.readFileSync(path.join(dir, base + '.meta.json'), 'utf8')); } catch {}
              fs.writeFileSync(path.join(dir, newId + '.meta.json'), JSON.stringify({ ...(om || {}), title: newMeta.name, userRenamed: true, model: (om && om.model) || orig.model, parentSessionId: orig.acpSessionId, createdAt: new Date().toISOString() }, null, 2));
            } catch {}
            newMeta.acpSessionId = newId;
            newMeta.sessionId = newId;
            newMeta.syncLine = cloned.length;
            transcriptPathCache.set(newId, { path: path.join(dir, newId + '.jsonl'), at: Date.now() });
          } catch {}
        }
      }
    }
  }

  fs.mkdirSync(chatDir(newId), { recursive: true });
  fs.writeFileSync(eventsPath(newId), outRecords.map((r) => JSON.stringify(r) + '\n').join(''));
  saveMeta(newMeta);
  return json(res, 200, { chat: newMeta });
}

async function handleRegenerate(req, res, chatId) {
  const meta = loadMeta(chatId);
  if (!meta) return json(res, 404, { error: 'chat not found' });
  if (promptByChat.has(chatId)) return json(res, 409, { error: 'the agent is still working' });
  let raw = [];
  try { raw = fs.readFileSync(eventsPath(chatId), 'utf8').split('\n').filter(Boolean); } catch {}
  const recs = raw.map((l) => { try { return JSON.parse(l); } catch { return null; } });
  let lastUserIdx = -1, userTotal = 0;
  for (let i = 0; i < recs.length; i++) {
    if (recs[i] && recs[i].kind === 'user') { lastUserIdx = i; userTotal++; }
  }
  if (lastUserIdx < 0) return json(res, 400, { error: 'nothing to regenerate' });
  const userRec = recs[lastUserIdx];
  const reservation = { chatId, reserved: true };
  promptByChat.set(chatId, reservation);
  try {
    if (meta.acpSessionId) {
      const tp = findSessionFile(meta.acpSessionId);
      if (tp) {
        const lines = readTranscriptLines(tp);
        if (lines) {
          const cut = transcriptCutBeforePrompt(lines, userTotal);
          if (cut < lines.length) {
            try {
              fs.writeFileSync(tp, lines.slice(0, cut).join('\n') + (cut ? '\n' : ''));
              transcriptSyncState.delete(chatId);
              meta.syncLine = cut;
            } catch {}
          }
        }
      }
      const entry = sessionsById.get(meta.acpSessionId);
      const client = (entry && entry.client) || getClient(meta.cwd);
      try { if (client && client.isAlive()) await client.call('session/close', { sessionId: meta.acpSessionId }); } catch {}
      sessionsById.delete(meta.acpSessionId);
      transcriptPathCache.delete(meta.acpSessionId);
    }
    try {
      fs.writeFileSync(eventsPath(chatId), raw.slice(0, lastUserIdx).join('\n') + (lastUserIdx ? '\n' : ''));
    } catch (e) { return json(res, 500, { error: 'failed to rewrite chat: ' + e.message }); }
    saveMeta(meta);
  } finally {
    if (promptByChat.get(chatId) === reservation) promptByChat.delete(chatId);
  }

  const body = { text: userRec.text || '' };
  const images = [];
  for (const a of Array.isArray(userRec.attachments) ? userRec.attachments : []) {
    if (a && a.kind === 'image' && a.file) {
      try {
        const p = path.join(chatDir(chatId), 'uploads', a.file);
        images.push({ name: a.name || a.file, mimeType: a.mimeType || 'image/png', data: fs.readFileSync(p).toString('base64') });
      } catch {}
    }
  }
  if (images.length) body.images = images;
  return await startSend(res, chatId, body, meta);
}

function resolveInteraction(chatId, id, optionId) {
  const pi = pendingInteractions.get(id);
  if (!pi || pi.resolved || pi.chatId !== chatId) return { ok: false, error: 'this request is no longer relevant' };
  let result, name = null;
  if (!optionId) {
    result = { outcome: { outcome: 'cancelled' } };
  } else {
    const opt = pi.options.find((o) => o.optionId === optionId);
    if (!opt) return { ok: false, error: 'unknown option' };
    name = opt.name;
    result = { outcome: { outcome: 'selected', optionId } };
  }
  pi.resolved = true;
  pendingInteractions.delete(id);
  pi.resolve(result);
  rec(chatId, pi.ctx && pi.ctx.active ? pi.ctx : promptByChat.get(chatId), { ts: Date.now(), kind: 'interaction_resolved', id, optionId: optionId || null, name, outcome: optionId ? 'selected' : 'cancelled' });
  return { ok: true };
}

// --- import existing cmdc sessions ---
async function listSessionsForProject(project) {
  const client = getClient(project.path);
  await client.ensure();
  const r = await client.call('session/list', { cwd: project.path });
  const sessions = Array.isArray(r?.sessions) ? r.sessions : [];
  const imported = new Map();
  for (const id of fs.readdirSync(CHATS_DIR).filter(validId)) {
    const m = loadMeta(id);
    if (m && m.acpSessionId && m.projectId === project.id) imported.set(m.acpSessionId, m.id);
  }
  return sessions.map((s) => ({ ...s, importedChatId: imported.get(s.sessionId) || null }));
}

async function importSession(project, sessionId, title) {
  for (const id of fs.readdirSync(CHATS_DIR).filter(validId)) {
    const m = loadMeta(id);
    if (m && m.acpSessionId === sessionId) return { chat: m, existed: true };
  }
  const client = getClient(project.path);
  await client.ensure();
  const id = crypto.randomUUID();
  const meta = {
    id,
    name: String(title || '').trim() || 'Session import',
    nameAuto: false,
    cwd: path.resolve(project.path),
    projectId: project.id,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    permissionMode: 'yolo',
    acpSessionId: sessionId,
    sessionId,
    imported: true,
  };
  fs.mkdirSync(chatDir(id), { recursive: true });
  fs.writeFileSync(eventsPath(id), '');
  saveMeta(meta);
  const entry = ensureSessionEntry(sessionId, client);
  entry.chatId = id;
  const ctx = { chatId: id, sessionId, client, res: null, send: () => {}, startedAt: Date.now(), text: '', tools: new Map(), active: true, streamOpen: false, replay: true, replayNeedTurn: false, replayHasAssistant: false };
  promptBySession.set(sessionId, ctx);
  try {
    const r = await client.call('session/load', { sessionId, cwd: project.path, mcpServers: [] });
    if (r?.modes) entry.modes = r.modes;
    if (r?.configOptions && r.configOptions.length) entry.configOptions = r.configOptions;
  } catch (e) {
    promptBySession.delete(sessionId);
    try { fs.renameSync(chatDir(id), path.join(TRASH_DIR, id + '-' + Date.now())); } catch {}
    throw e;
  }
  if (ctx.replayHasAssistant) {
    rec(id, ctx, { ts: Date.now(), kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_end', turnNumber: 1, hadToolCalls: ctx.tools.size > 0 } } });
  }
  ctx.active = false;
  promptBySession.delete(sessionId);
  meta.lastPreview = 'Imported a cmdc session';
  meta.lastAt = Date.now();
  saveMeta(meta);
  return { chat: meta, existed: false };
}

// --- project file index for @ mentions ---
const fileIndexCache = new Map(); // chatId -> { at, files }
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.venv', 'venv', '__pycache__', '.idea', '.vscode', 'coverage', 'target', '.cache', 'vendor']);
function listProjectFiles(meta) {
  const cached = fileIndexCache.get(meta.id);
  if (cached && Date.now() - cached.at < 60 * 1000 && cached.cwd === meta.cwd) return cached.files;
  const root = path.resolve(meta.cwd);
  const files = [];
  const stack = [{ dir: root, rel: '', depth: 0 }];
  while (stack.length && files.length < 4000) {
    const { dir, rel, depth } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.name.startsWith('.') && e.name !== '.env.example') continue;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || depth >= 5) continue;
        stack.push({ dir: path.join(dir, e.name), rel: rel ? rel + '/' + e.name : e.name, depth: depth + 1 });
      } else if (e.isFile()) {
        files.push(rel ? rel + '/' + e.name : e.name);
        if (files.length >= 4000) break;
      }
    }
  }
  fileIndexCache.set(meta.id, { at: Date.now(), cwd: meta.cwd, files });
  return files;
}

// --- taste ---
function safeReadText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}
function readCmdConfig(cwd) {
  try { return JSON.parse(fs.readFileSync(path.join(cwd, '.commandcode', 'config.json'), 'utf8')); } catch { return null; }
}
function tasteFileFor(meta, scope) {
  if (scope === 'global') return path.join(HOME, '.commandcode', 'taste', 'taste.md');
  return meta ? path.join(meta.cwd, '.commandcode', 'taste', 'taste.md') : null;
}

// --- cmdc CLI-backed settings ---
function runCmdcAsync(args, timeoutMs = 25000, cwdOverride) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [CMDC_ENTRY, '--no-auto-update', ...args], {
        cwd: cwdOverride || HOME || __dirname,
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', CI: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) { return resolve({ ok: false, code: -1, out: e.message || String(e) }); }
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ ok: false, code: -1, out: (out + err + '\n[timeout]').trim() }); }, timeoutMs);
    child.stdout.setEncoding('utf8'); child.stdout.on('data', (c) => { out += c; });
    child.stderr.setEncoding('utf8'); child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: -1, out: (out + err + e.message).trim() }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, out: (out || err || '').trim() }); });
  });
}
const cliCache = new Map();
const cliInflight = new Map();
function refreshCliCache(key, args, timeoutMs) {
  if (cliInflight.has(key)) return cliInflight.get(key);
  const p = runCmdcAsync(args, timeoutMs)
    .then((r) => { cliCache.set(key, { at: Date.now(), data: r }); return r; })
    .catch((e) => ({ ok: false, code: -1, out: String((e && e.message) || e) }))
    .finally(() => { cliInflight.delete(key); });
  cliInflight.set(key, p);
  return p;
}
function runCmdcCached(key, args, ttlMs = 60 * 1000, timeoutMs) {
  const hit = cliCache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < ttlMs) return Promise.resolve(hit.data);
  if (hit) {
    refreshCliCache(key, args, timeoutMs).catch(() => {});
    return Promise.resolve(hit.data);
  }
  return refreshCliCache(key, args, timeoutMs);
}
function invalidateCliCache(prefix) {
  for (const k of [...cliCache.keys()]) if (k === prefix || k.startsWith(prefix + ' ')) cliCache.delete(k);
}
const WARM_SETTINGS = process.env.CMDC_WEB_NO_WARM !== '1';
async function warmSettingsCache() {
  const tasks = [
    ['status', ['status']],
    ['mcp list', ['mcp', 'list']],
    ['skills list', ['skills', 'list']],
    ['mods list', ['mods', 'list']],
    ['taste list', ['taste', 'list']],
    ['cloud list', ['cloud', 'list']],
    ['providers --json', ['providers', '--json']],
  ];
  let idx = 0;
  const worker = async () => {
    while (idx < tasks.length) {
      const [key, args] = tasks[idx++];
      await refreshCliCache(key, args).catch(() => {});
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}
function parseStatusText(text) {
  const t = String(text || '');
  const out = { authenticated: null, username: '', provider: '', plan: '' };
  if (/Authentication verified|Authenticated as/i.test(t)) out.authenticated = true;
  else if (/not authenticated|authentication failed|not logged in/i.test(t)) out.authenticated = false;
  const mu = t.match(/Authenticated as\s+([^\s]+)/i); if (mu) out.username = mu[1];
  const mp = t.match(/Provider:\s*(.+)/i); if (mp) out.provider = mp[1].trim();
  const ml = t.match(/Plan:\s*(.+)/i); if (ml) out.plan = ml[1].trim();
  return out;
}
function localSystemInfo() {
  let version = '';
  try { version = JSON.parse(fs.readFileSync(path.join(path.dirname(CMDC_ENTRY), '..', 'package.json'), 'utf8')).version || ''; } catch {}
  const memGb = Math.round(os.totalmem() / 1073741824);
  const up = Math.floor(os.uptime());
  const uptime = (Math.floor(up / 3600) ? Math.floor(up / 3600) + 'h ' : '') + Math.floor((up % 3600) / 60) + 'm';
  let user = ''; try { user = os.userInfo().username; } catch {}
  const items = [
    { k: 'Version', v: version || '—' },
    { k: 'Platform', v: process.platform + ' (' + process.arch + ')' },
    { k: 'Hostname', v: os.hostname() },
    { k: 'User', v: user },
    { k: 'CPUs', v: String(os.cpus().length) },
    { k: 'Memory', v: memGb + ' GB' },
    { k: 'Uptime', v: uptime },
    { k: 'Home', v: HOME },
    { k: 'Node', v: process.version },
  ];
  if (process.env.SHELL || process.env.ComSpec) items.push({ k: 'Shell', v: process.env.SHELL || process.env.ComSpec });
  const text = items.map((x) => x.k + ': ' + x.v).join('\n');
  return { items, text };
}
function parseMcpList(text) {
  const servers = [];
  const lines = String(text || '').split(/\r?\n/);
  let cols = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^Total:/i.test(line)) break;
    if (!line) continue;
    if (/^MCP Servers$/i.test(line)) continue;
    if (!cols && /^NAME\b/i.test(line) && /\bTYPE\b/i.test(line)) { cols = line.split(/\s{2,}/); continue; }
    if (!cols) continue;
    const parts = line.split(/\s{2,}/);
    if (parts.length < 2) continue;
    const row = {};
    cols.forEach((c, i) => { row[c.toLowerCase()] = (parts[i] || '').trim(); });
    if (!row.name) continue;
    servers.push({ name: row.name, transport: row.type || row.transport || '', scope: row.scope || '', auth: row.auth || '', status: row.status || '' });
  }
  return servers;
}
function parseMcpDetails(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = raw.match(/^\s*([A-Za-z][A-Za-z0-9 _-]*?)\s*:\s+(.+?)\s*$/);
    if (m) out[m[1].trim().toLowerCase().replace(/\s+/g, '')] = m[2].trim();
  }
  return out;
}
function parseSkillsList(text) {
  const out = { installed: [], bundled: [] };
  const lines = String(text || '').split(/\r?\n/);
  let section = null;
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    const sh = t.match(/^(Project|Global|Bundled)\s+\((\d+)\)$/);
    if (sh) { section = sh[1].toLowerCase(); continue; }
    if (section !== 'project' && section !== 'global' && section !== 'bundled') continue;
    const it = raw.match(/^\s{2,}(\S+)\s+·\s+(.*)$/);
    if (!it) continue;
    const item = { name: it[1], description: it[2].trim() };
    if (section === 'bundled') out.bundled.push(item);
    else out.installed.push({ ...item, scope: section });
  }
  return out;
}
function parseModsList(text) {
  const mods = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = raw.match(/^\s{2,}(\S+)\s+·\s+(\S+)\s+·\s+(.*)$/);
    if (!m) continue;
    const detail = m[3].trim();
    mods.push({ name: m[1], scope: m[2], detail, disabled: /\(disabled\)/.test(detail) });
  }
  return mods;
}
function parseCloudList(text) {
  const out = [];
  let header = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    if (!header && /^SESSION\b/.test(line.trim()) && /\bSTATUS\b/.test(line)) {
      const sIdx = line.indexOf('STATUS'), aIdx = line.indexOf('AGE'), rIdx = line.indexOf('REPO');
      if (sIdx > 0 && aIdx > sIdx && rIdx > aIdx) header = { sIdx, aIdx, rIdx };
      continue;
    }
    if (!header) continue;
    const id = line.slice(0, header.sIdx).trim();
    if (!id) continue;
    out.push({ id, status: line.slice(header.sIdx, header.aIdx).trim(), age: line.slice(header.aIdx, header.rIdx).trim(), repo: line.slice(header.rIdx).trim() });
  }
  return out;
}
function parseTasteList(text) {
  const packages = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!/^\s{2,}\S/.test(line)) continue;
    const m = line.match(/^\s{2,}(\S+)(.*?)\s{2,}\((\d+) learnings?([^)]*)\)\s*$/i);
    if (!m) continue;
    packages.push({ name: m[1], isPublic: /\[public\]/.test(m[2] || ''), learnings: Number(m[3]), updated: (m[4] || '').replace(/^,\s*/, '').trim() });
  }
  return packages;
}

// --- scheduled prompts ---
const SCHEDULES_FILE = path.join(DATA_DIR, 'schedules.json');
function loadSchedules() {
  try { const a = JSON.parse(fs.readFileSync(SCHEDULES_FILE, 'utf8')); return Array.isArray(a) ? a : []; } catch { return []; }
}
function saveSchedules(list) { fs.writeFileSync(SCHEDULES_FILE, JSON.stringify(list, null, 2)); }
let schedBusy = false;
async function tickSchedules() {
  if (schedBusy) return;
  const list = loadSchedules();
  let changed = false;
  const now = Date.now();
  for (const s of list) {
    if (!s.enabled || !s.nextAt || s.nextAt > now) continue;
    if (!loadMeta(s.chatId) || promptByChat.has(s.chatId)) { s.nextAt = now + 60 * 1000; changed = true; continue; }
    changed = true;
    schedBusy = true;
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/chats/${s.chatId}/send`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth-Token': TOKEN }, body: JSON.stringify({ text: s.text }),
      });
      if (r.body) { for await (const chunk of r.body) {} }
      s.lastAt = Date.now();
      s.nextAt = Date.now() + Math.max(1, Number(s.intervalMin) || 60) * 60000;
    } catch { s.nextAt = Date.now() + 60000; }
    finally { schedBusy = false; }
    saveSchedules(list);
  }
  if (changed) saveSchedules(list);
}

// --- git helpers ---
function gitAsync(cwd, args) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', ['-c', 'safe.directory=*', ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', FORCE_COLOR: '0' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) { return resolve({ ok: false, out: e.message || String(e), stdout: '', stderr: e.message || String(e) }); }
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ ok: false, out: 'timeout', stdout: out, stderr: err }); }, 20000);
    child.stdout.setEncoding('utf8'); child.stdout.on('data', (c) => { out += c; });
    child.stderr.setEncoding('utf8'); child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, out: e.message || String(e), stdout: out, stderr: err }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, out: (out || err).trim(), stdout: out, stderr: err }); });
  });
}

// --- usage stats ---
function collectStats() {
  const projects = loadProjects();
  const projName = new Map(projects.map((p) => [p.id, p.name]));
  const defModel = defaultModel() || 'default';
  const totals = { chats: 0, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cost: 0, durationMs: 0 };
  const byDay = new Map(), byModel = new Map(), byProject = new Map();
  const add = (map, key, inc) => {
    let e = map.get(key);
    if (!e) { e = { key, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cost: 0 }; map.set(key, e); }
    e.turns += inc.turns; e.inputTokens += inc.inputTokens; e.outputTokens += inc.outputTokens; e.cacheReadTokens += inc.cacheReadTokens; e.cost += inc.cost;
    return e;
  };
  const ids = (() => { try { return fs.readdirSync(CHATS_DIR).filter(validId); } catch { return []; } })();
  for (const id of ids) {
    const meta = loadMeta(id); if (!meta) continue;
    totals.chats++;
    let lines = [];
    try { lines = fs.readFileSync(eventsPath(id), 'utf8').split('\n').filter(Boolean); } catch {}
    let sessionCost = 0;
    const turns = [];
    for (const line of lines) {
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (r.kind === 'usage' && r.cost && typeof r.cost.amount === 'number') sessionCost = r.cost.amount;
      if (r.kind === 'cmdc' && r.payload && r.payload.type === 'result' && r.payload.usage) {
        turns.push({
          ts: r.ts || Date.now(),
          input: r.payload.usage.inputTokens || 0,
          output: r.payload.usage.outputTokens || 0,
          cache: r.payload.usage.cacheReadTokens || 0,
          duration: r.payload.durationMs || 0,
        });
      }
    }
    const model = meta.model || defModel;
    const projLabel = projName.get(meta.projectId) || 'No project';
    for (const t of turns) {
      const inc = { turns: 1, inputTokens: t.input, outputTokens: t.output, cacheReadTokens: t.cache, cost: 0 };
      totals.turns++; totals.inputTokens += t.input; totals.outputTokens += t.output; totals.cacheReadTokens += t.cache; totals.durationMs += t.duration;
      const day = new Date(t.ts).toISOString().slice(0, 10);
      add(byDay, day, inc);
      add(byModel, model, inc);
      add(byProject, projLabel, inc);
    }
    if (sessionCost > 0) {
      totals.cost += sessionCost;
      const key = new Date(meta.lastAt || meta.updatedAt || Date.now()).toISOString().slice(0, 10);
      add(byDay, key, { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cost: sessionCost });
      add(byModel, model, { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cost: sessionCost });
      add(byProject, projLabel, { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cost: sessionCost });
    }
  }
  const fmt = (m, keyName) => [...m.values()].map((e) => ({ [keyName]: e.key, turns: e.turns, inputTokens: e.inputTokens, outputTokens: e.outputTokens, cacheReadTokens: e.cacheReadTokens, cost: e.cost }));
  return {
    totals,
    byDay: fmt(byDay, 'date').sort((a, b) => a.date.localeCompare(b.date)),
    byModel: fmt(byModel, 'model').sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens)),
    byProject: fmt(byProject, 'project').sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens)),
  };
}

// --- static ---

// --- static ---
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('not found'); return; }
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    const isSw = path.basename(file) === 'sw.js';
    const etag = isSw ? 'W/"sw-' + WEB_VERSION + '"' : 'W/"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' });
      res.end();
      return;
    }
    fs.readFile(file, (err2, buf) => {
      if (err2) { res.writeHead(404); res.end('not found'); return; }
      if (isSw) buf = Buffer.from(buf.toString('utf8').replace(/__CMDC_VERSION__/g, WEB_VERSION));
      sendBody(req, res, 200, { 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: etag }, buf, COMPRESSIBLE_RE.test(type));
    });
  });
}

// --- router ---
const server = http.createServer(async (req, res) => {
  res._req = req;
  applySecurityHeaders(req, res);
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);

  if (req.method === 'GET' && !pathname.startsWith('/api/')) return serveStatic(req, res, pathname);
  if (!pathname.startsWith('/api/')) { res.writeHead(404); res.end(); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) {
    return json(res, 403, { error: 'cross-origin request rejected' });
  }
  if (pathname === '/api/logout' && req.method === 'POST') {
    res.setHeader('Set-Cookie', sessionCookieHeader(req, '', 0));
    return json(res, 200, { ok: true });
  }
  const authBlock = authBlockSeconds(req);
  if (authBlock) {
    res.setHeader('Retry-After', String(authBlock));
    return json(res, 429, { error: 'too many failed auth attempts, try again later' });
  }
  if (!authed(req)) { recordAuthFailure(req); return json(res, 401, { error: 'unauthorized' }); }
  clearAuthFailures(req);
  ensureSessionCookie(req, res);

  try {
    if (pathname === '/api/version' && req.method === 'GET') {
      return json(res, 200, { version: WEB_VERSION, latest: LATEST_VERSION });
    }

    if (pathname === '/api/chats' && req.method === 'GET') {
      const ids = fs.readdirSync(CHATS_DIR).filter(validId);
      const chats = ids.map(loadMeta).filter(Boolean)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .map((m) => ({ ...m, running: promptByChat.has(m.id) }));
      return json(res, 200, { chats });
    }

    if (pathname === '/api/chats' && req.method === 'POST') {
      const body = await readBody(req);
      let cwd = String(body.cwd || '').trim();
      let proj = null;
      if (body.projectId) {
        proj = loadProjects().find((p) => p.id === body.projectId);
        if (!proj) return json(res, 400, { error: 'project not found' });
        cwd = proj.path;
      }
      if (!cwd) return json(res, 400, { error: 'specify a project folder' });
      let st;
      try { st = fs.statSync(cwd); } catch { return json(res, 400, { error: 'folder not found: ' + cwd }); }
      if (!st.isDirectory()) return json(res, 400, { error: 'not a folder: ' + cwd });
      const id = crypto.randomUUID();
      const customName = String(body.name || '').trim();
      const meta = {
        id,
        name: customName || path.basename(cwd.replace(/[\\/]+$/, '')) || cwd,
        nameAuto: !customName,
        cwd: path.resolve(cwd),
        projectId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        permissionMode: ['yolo', 'accept-edits', 'dont-ask', 'plan', 'default'].includes(body.permissionMode) ? body.permissionMode : 'yolo',
        model: String(body.model || '').trim() || undefined,
        effort: ['off', 'low', 'medium', 'high', 'max'].includes(body.effort) ? body.effort : undefined,
        acpSessionId: null,
      };
      if (proj) {
        meta.projectId = proj.id;
        if (!customName) meta.name = proj.name;
      } else {
        const p2 = findOrCreateProject(meta.cwd);
        meta.projectId = p2.id;
      }
      fs.mkdirSync(chatDir(id), { recursive: true });
      saveMeta(meta);
      fs.writeFileSync(eventsPath(id), '');
      return json(res, 200, { chat: meta });
    }

    if (pathname === '/api/projects' && req.method === 'GET') {
      assignProjectsToChats();
      const projects = loadProjects();
      const ids = fs.readdirSync(CHATS_DIR).filter(validId);
      const counts = {};
      for (const id of ids) { const m = loadMeta(id); if (m && m.projectId) counts[m.projectId] = (counts[m.projectId] || 0) + 1; }
      return json(res, 200, { projects: projects.map((p) => ({ ...p, exists: fs.existsSync(p.path), chatCount: counts[p.id] || 0 })) });
    }

    if (pathname === '/api/projects' && req.method === 'POST') {
      const body = await readBody(req);
      const dir = String(body.path || '').trim();
      if (!dir) return json(res, 400, { error: 'specify a project folder' });
      let st;
      try { st = fs.statSync(dir); } catch { return json(res, 400, { error: 'folder not found: ' + dir }); }
      if (!st.isDirectory()) return json(res, 400, { error: 'not a folder: ' + dir });
      const all = loadProjects();
      let proj = all.find((x) => samePath(x.path, dir));
      if (proj) return json(res, 200, { project: proj, existed: true });
      proj = { id: crypto.randomUUID(), name: String(body.name || '').trim() || path.basename(path.resolve(dir).replace(/[\\/]+$/, '')) || path.resolve(dir), path: path.resolve(dir), createdAt: Date.now() };
      all.push(proj);
      saveProjects(all);
      return json(res, 200, { project: proj, existed: false });
    }

    const pm = pathname.match(/^\/api\/projects\/([^/]+)(?:\/(sessions|import-session))?$/);
    if (pm && validId(pm[1])) {
      const pid = pm[1];
      const pact = pm[2];
      const all = loadProjects();
      const idx = all.findIndex((p) => p.id === pid);
      if (idx < 0) return json(res, 404, { error: 'project not found' });
      if (!pact && req.method === 'PATCH') {
        const body = await readBody(req);
        if (body.name !== undefined) { const nm = String(body.name).trim(); if (nm) all[idx].name = nm; }
        saveProjects(all);
        return json(res, 200, { project: all[idx] });
      }
      if (!pact && req.method === 'DELETE') {
        if (promptByChat.has(pid)) return json(res, 409, { error: 'the agent is still working' });
        // unassign its chats (keep them)
        for (const cid of fs.readdirSync(CHATS_DIR).filter(validId)) {
          const m = loadMeta(cid);
          if (m && m.projectId === pid) { m.projectId = null; saveMeta(m); }
        }
        all.splice(idx, 1);
        saveProjects(all);
        return json(res, 200, { ok: true });
      }
      if (pact === 'sessions' && req.method === 'GET') {
        try {
          const sessions = await listSessionsForProject(all[idx]);
          return json(res, 200, { sessions });
        } catch (e) {
          return json(res, 502, { error: 'failed to get sessions: ' + (e.message || String(e)) });
        }
      }
      if (pact === 'import-session' && req.method === 'POST') {
        const body = await readBody(req);
        const sid = String(body.sessionId || '').trim();
        if (!sid) return json(res, 400, { error: 'sessionId is required' });
        try {
          const r = await importSession(all[idx], sid, body.title);
          return json(res, 200, r);
        } catch (e) {
          return json(res, 502, { error: 'failed to import the session: ' + (e.message || String(e)) });
        }
      }
    }

    if (pathname === '/api/hosts' && req.method === 'GET') {
      const hs = allHosts();
      const reach = await Promise.all(hs.map((h) => pingHost(h)));
      return json(res, 200, { hosts: hs.map((h, i) => ({ ...hostPublic(h), reachable: reach[i] })) });
    }

    if (pathname === '/api/hosts' && req.method === 'POST') {
      const body = await readBody(req);
      const url = String(body.url || '').trim().replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(url)) return json(res, 400, { error: 'URL must start with http:// or https://' });
      const name = String(body.name || '').trim() || url;
      const token = String(body.token || '').trim();
      const probe = { id: 'new', name, url, token };
      const ok = await pingHost(probe);
      if (!ok) return json(res, 400, { error: 'failed to connect (check the URL and token)' });
      const list = loadExtraHosts();
      if (list.some((h) => h.url.replace(/\/+$/, '').toLowerCase() === url.toLowerCase())) return json(res, 400, { error: 'this server is already added' });
      const host = { id: 'h-' + crypto.randomBytes(4).toString('hex'), name, url, token };
      list.push(host);
      saveExtraHosts(list);
      return json(res, 200, { host: hostPublic(host) });
    }

    const hm = pathname.match(/^\/api\/hosts\/([^/]+)$/);
    if (hm) {
      const hid = hm[1];
      if (hid === 'local') return json(res, 400, { error: 'the local server cannot be changed' });
      const list = loadExtraHosts();
      const idx = list.findIndex((h) => h.id === hid);
      if (idx < 0) return json(res, 404, { error: 'server not found' });
      if (req.method === 'PATCH') {
        const body = await readBody(req);
        if (body.name !== undefined) { const nm = String(body.name).trim(); if (nm) list[idx].name = nm; }
        if (body.url !== undefined) { const u = String(body.url).trim().replace(/\/+$/, ''); if (/^https?:\/\//i.test(u)) list[idx].url = u; }
        if (body.token !== undefined) list[idx].token = String(body.token).trim();
        saveExtraHosts(list);
        return json(res, 200, { host: hostPublic(list[idx]) });
      }
      if (req.method === 'DELETE') {
        list.splice(idx, 1);
        saveExtraHosts(list);
        return json(res, 200, { ok: true });
      }
    }

    if (pathname.startsWith('/api/h/')) {
      const rest = pathname.slice('/api/h/'.length);
      const slash = rest.indexOf('/');
      const hid = slash < 0 ? rest : rest.slice(0, slash);
      const sub = slash < 0 ? '' : rest.slice(slash);
      const host = allHosts().find((h) => h.id === hid);
      if (!host) return json(res, 404, { error: 'server not found' });
      return await proxyToHost(host, '/api' + sub, req, res, url);
    }

    if (pathname === '/api/models' && req.method === 'GET') {
      return json(res, 200, loadModels(url.searchParams.get('refresh') === '1'));
    }

    if (pathname === '/api/search' && req.method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      if (q.length < 2) return json(res, 200, { results: [] });
      const results = [];
      const projects = loadProjects();
      const projName = new Map(projects.map((p) => [p.id, p.name]));
      for (const id of fs.readdirSync(CHATS_DIR).filter(validId)) {
        const meta = loadMeta(id); if (!meta) continue;
        if ((meta.name || '').toLowerCase().includes(q)) {
          results.push({ chatId: id, name: meta.name, project: projName.get(meta.projectId) || null, ts: meta.lastAt || meta.updatedAt || 0, role: 'chat', snippet: meta.lastPreview || meta.cwd || '' });
        }
        let lines = [];
        try { lines = fs.readFileSync(eventsPath(id), 'utf8').split('\n').filter(Boolean); } catch {}
        let count = 0;
        for (const line of lines) {
          let r; try { r = JSON.parse(line); } catch { continue; }
          let text = null, role = null;
          if (r.kind === 'user') { text = r.text || ''; role = 'user'; }
          else if (r.kind === 'cmdc' && r.payload && r.payload.type === 'result' && r.payload.finalText) { text = r.payload.finalText; role = 'assistant'; }
          if (!text) continue;
          const low = text.toLowerCase();
          const idx = low.indexOf(q);
          if (idx < 0) continue;
          const start = Math.max(0, idx - 60), end = Math.min(text.length, idx + q.length + 80);
          results.push({ chatId: id, name: meta.name, project: projName.get(meta.projectId) || null, ts: r.ts || 0, role, snippet: (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '') });
          if (++count >= 5) break;
        }
      }
      results.sort((a, b) => (b.ts || 0) - (a.ts || 0));
      return json(res, 200, { results: results.slice(0, 60) });
    }

    if (pathname === '/api/stats' && req.method === 'GET') {
      try { return json(res, 200, collectStats()); }
      catch (e) { return json(res, 500, { error: e.message || String(e) }); }
    }

    if (pathname === '/api/taste' && req.method === 'GET') {
      const chatId = url.searchParams.get('chatId');
      const meta = chatId && validId(chatId) ? loadMeta(chatId) : null;
      const gCfg = readCmdConfig(HOME) || {};
      const gFile = tasteFileFor(null, 'global');
      const files = [{
        scope: 'global', label: 'Global (~/.commandcode)',
        path: gFile, exists: fs.existsSync(gFile), content: safeReadText(gFile),
        enabled: gCfg.tasteLearning !== false,
      }];
      if (meta) {
        const pFile = tasteFileFor(meta, 'project');
        const pCfg = readCmdConfig(meta.cwd);
        const proj = meta.projectId ? loadProjects().find((p) => p.id === meta.projectId) : null;
        files.push({
          scope: 'project', label: 'Project: ' + (proj ? proj.name : path.basename(meta.cwd)),
          path: pFile, exists: fs.existsSync(pFile), content: safeReadText(pFile),
          enabled: pCfg ? pCfg.tasteLearning !== false : true,
        });
      }
      return json(res, 200, { files });
    }
    if (pathname === '/api/taste/save' && req.method === 'POST') {
      const b = await readBody(req);
      const scope = b.scope === 'project' ? 'project' : 'global';
      const meta = b.chatId && validId(b.chatId) ? loadMeta(b.chatId) : null;
      if (scope === 'project' && !meta) return json(res, 400, { error: 'no open chat for this project' });
      const file = tasteFileFor(meta, scope);
      if (!file) return json(res, 400, { error: 'failed to resolve the path' });
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(b.content ?? ''), 'utf8');
      } catch (e) { return json(res, 500, { error: e.message || String(e) }); }
      return json(res, 200, { ok: true, path: file });
    }
    if (pathname === '/api/taste/toggle' && req.method === 'POST') {
      const b = await readBody(req);
      const action = b.action === 'disable' ? 'disable' : 'enable';
      const scope = b.scope === 'project' ? 'project' : 'global';
      const meta = b.chatId && validId(b.chatId) ? loadMeta(b.chatId) : null;
      if (scope === 'project' && !meta) return json(res, 400, { error: 'no open chat for this project' });
      const args = ['taste', action];
      if (scope === 'global') args.push('-u');
      const r = await runCmdcAsync(args, 25000, scope === 'project' ? meta.cwd : HOME);
      return json(res, r.ok ? 200 : 400, { ok: r.ok, out: r.out, error: r.ok ? undefined : (r.out || 'error').slice(0, 1000) });
    }

    if (pathname === '/api/settings/overview' && req.method === 'GET') {
      const st = await runCmdcCached('status', ['status']);
      const account = parseStatusText(st.out);
      const sys = localSystemInfo();
      return json(res, 200, { status: st.out, info: sys.text, whoami: '', account, system: sys.items });
    }
    if (pathname === '/api/settings/mcp') {
      if (req.method === 'GET') {
        const r = await runCmdcCached('mcp list', ['mcp', 'list']);
        const servers = parseMcpList(r.out);
        const withDetails = url.searchParams.get('details') === '1';
        if (withDetails && servers.length) {
          const details = await Promise.all(servers.map((s) => runCmdcCached('mcp get ' + s.name, ['mcp', 'get', s.name], 5 * 60 * 1000).then((x) => parseMcpDetails(x.out)).catch(() => ({}))));
          servers.forEach((s, i) => {
            const d = details[i] || {};
            if (d.url) s.url = d.url;
            if (d.command) s.command = d.command;
            if (d.args) s.args = d.args;
            if (d.transport && !s.transport) s.transport = d.transport;
            if (d.status && !s.status) s.status = d.status;
          });
        }
        return json(res, 200, { text: r.out, servers });
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        const action = b.action;
        let args;
        if (action === 'add') {
          const name = String(b.name || '').trim();
          if (!name) return json(res, 400, { error: 'server name is required' });
          args = ['mcp', 'add', name];
          const transport = b.transport === 'http' ? 'http' : 'stdio';
          const url = String(b.url || '').trim();
          if (transport === 'http') {
            if (!url) return json(res, 400, { error: 'URL is required for http' });
            args.push(url);
          }
          args.push('-t', transport, '-s', b.scope || 'user');
          for (const line of String(b.env || '').split(/\r?\n/)) { const t = line.trim(); if (t) args.push('-e', t); }
          for (const line of String(b.headers || '').split(/\r?\n/)) { const t = line.trim(); if (t) args.push('-H', t); }
          if (transport === 'stdio') {
            const cmd = String(b.command || '').trim().split(/\s+/).filter(Boolean);
            if (cmd.length) args.push('--', ...cmd);
          }
        } else if (action === 'remove') {
          const name = String(b.name || '').trim();
          if (!name) return json(res, 400, { error: 'server name is required' });
          args = ['mcp', 'remove', name];
          if (b.scope && ['local', 'project', 'user'].includes(b.scope)) args.push('-s', b.scope);
        } else return json(res, 400, { error: 'unknown action' });
        const r = await runCmdcAsync(args);
        if (r.ok) invalidateCliCache('mcp');
        return json(res, r.ok ? 200 : 400, { ok: r.ok, out: r.out, error: r.ok ? undefined : (r.out || 'error').slice(0, 1000) });
      }
    }
    if (pathname === '/api/settings/skills') {
      if (req.method === 'GET') {
        const r = await runCmdcCached('skills list', ['skills', 'list']);
        return json(res, 200, { text: r.out, ...parseSkillsList(r.out) });
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        let args;
        if (b.action === 'add') {
          const repo = String(b.repo || '').trim();
          if (!repo) return json(res, 400, { error: 'specify owner/repo' });
          args = ['skills', 'add', repo];
          if (b.global) args.push('-g');
          if (b.skill) args.push('-s', String(b.skill));
        } else if (b.action === 'remove') {
          const name = String(b.name || '').trim();
          if (!name) return json(res, 400, { error: 'specify a skill name' });
          args = ['skills', 'remove', name, '-y'];
          if (b.global) args.push('-g');
        } else return json(res, 400, { error: 'unknown action' });
        const r = await runCmdcAsync(args, 60000);
        if (r.ok) invalidateCliCache('skills');
        return json(res, r.ok ? 200 : 400, { ok: r.ok, out: r.out, error: r.ok ? undefined : (r.out || 'error').slice(0, 1000) });
      }
    }
    if (pathname === '/api/settings/mods') {
      if (req.method === 'GET') {
        const r = await runCmdcCached('mods list', ['mods', 'list']);
        return json(res, 200, { text: r.out, mods: parseModsList(r.out) });
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        const name = String(b.name || '').trim();
        const actions = ['enable', 'disable', 'remove', 'add'];
        if (!actions.includes(b.action) || !name) return json(res, 400, { error: 'action and name/source are required' });
        const args = ['mods', b.action, name];
        if (b.global) args.push('-g');
        const r = await runCmdcAsync(args, 60000);
        if (r.ok) invalidateCliCache('mods');
        return json(res, r.ok ? 200 : 400, { ok: r.ok, out: r.out, error: r.ok ? undefined : (r.out || 'error').slice(0, 1000) });
      }
    }
    if (pathname === '/api/settings/providers' && req.method === 'GET') {
      const r = await runCmdcCached('providers --json', ['providers', '--json']);
      try { return json(res, 200, JSON.parse(r.out)); }
      catch { return json(res, 200, { providers: [], raw: r.out }); }
    }
    if (pathname === '/api/settings/taste' && req.method === 'GET') {
      const r = await runCmdcCached('taste list', ['taste', 'list']);
      return json(res, 200, { text: r.out, packages: parseTasteList(r.out) });
    }
    if (pathname === '/api/settings/cloud') {
      if (req.method === 'GET') {
        const r = await runCmdcCached('cloud list', ['cloud', 'list']);
        return json(res, 200, { text: r.out, sessions: parseCloudList(r.out) });
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        const sid = String(b.sessionId || '').trim();
        if (b.action !== 'stop' || !sid) return json(res, 400, { error: 'sessionId is required for stop' });
        const r = await runCmdcAsync(['cloud', 'stop', sid]);
        if (r.ok) invalidateCliCache('cloud');
        return json(res, r.ok ? 200 : 400, { ok: r.ok, out: r.out, error: r.ok ? undefined : (r.out || 'error').slice(0, 1000) });
      }
    }
    if (pathname === '/api/settings/safety' && req.method === 'GET') {
      const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
      const base = path.join(HOME, '.commandcode');
      return json(res, 200, {
        config: readJson(path.join(base, 'config.json')),
        trustedProjects: readJson(path.join(base, 'trusted-projects.json')),
        trustedHooks: readJson(path.join(base, 'trusted-hooks.json')),
      });
    }

    if (pathname === '/api/browse' && req.method === 'GET') {
      const raw = (url.searchParams.get('path') || '').trim();
      if (!raw) return json(res, 200, { path: '', parent: null, dirs: listDrives().map((d) => (typeof d === 'string' ? { name: d, path: d } : d)) });
      const dir = path.resolve(raw);
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (e) { return json(res, 400, { error: 'cannot open the folder: ' + e.message }); }
      const dirs = entries.filter((e) => e.isDirectory()).map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const parent = path.dirname(dir);
      return json(res, 200, { path: dir, parent: parent === dir ? '' : parent, dirs });
    }

    const um = pathname.match(/^\/api\/chats\/([^/]+)\/uploads\/([a-z0-9-]+\.(?:png|jpe?g|webp|gif))$/i);
    if (um && validId(um[1]) && req.method === 'GET') {
      const file = path.join(chatDir(um[1]), 'uploads', um[2]);
      if (!fs.existsSync(file)) return json(res, 404, { error: 'not found' });
      const ext = path.extname(file).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : (ext === '.gif' ? 'image/gif' : (ext === '.webp' ? 'image/webp' : 'image/jpeg'));
      let buf;
      try { buf = fs.readFileSync(file); } catch { return json(res, 404, { error: 'not found' }); }
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=86400' });
      res.end(buf);
      return;
    }

    const sm = pathname.match(/^\/api\/chats\/([^/]+)\/schedules(?:\/([^/]+))?$/);
    if (sm && validId(sm[1])) {
      const chatId = sm[1];
      const sid = sm[2];
      const meta = loadMeta(chatId);
      if (!meta) return json(res, 404, { error: 'chat not found' });
      if (!sid && req.method === 'GET') {
        const list = loadSchedules().filter((s) => s.chatId === chatId).sort((a, b) => (a.nextAt || 0) - (b.nextAt || 0));
        return json(res, 200, { schedules: list });
      }
      if (!sid && req.method === 'POST') {
        const b = await readBody(req);
        const text = String(b.text || '').trim();
        const intervalMin = Math.max(1, Math.round(Number(b.intervalMin) || 0));
        if (!text) return json(res, 400, { error: 'prompt text is required' });
        if (!intervalMin) return json(res, 400, { error: 'specify the interval in minutes' });
        const list = loadSchedules();
        const s = { id: crypto.randomUUID(), chatId, text, intervalMin, enabled: true, createdAt: Date.now(), nextAt: Date.now() + intervalMin * 60000 };
        list.push(s); saveSchedules(list);
        return json(res, 200, { schedule: s });
      }
      if (sid && validId(sid)) {
        const list = loadSchedules();
        const idx = list.findIndex((s) => s.id === sid && s.chatId === chatId);
        if (idx < 0) return json(res, 404, { error: 'schedule not found' });
        if (req.method === 'PATCH') {
          const b = await readBody(req);
          if (b.enabled !== undefined) {
            list[idx].enabled = !!b.enabled;
            if (list[idx].enabled) list[idx].nextAt = Date.now() + Math.max(1, list[idx].intervalMin) * 60000;
          }
          if (b.text !== undefined) { const t = String(b.text).trim(); if (t) list[idx].text = t; }
          if (b.intervalMin !== undefined) { const n = Math.max(1, Math.round(Number(b.intervalMin) || 0)); if (n) { list[idx].intervalMin = n; list[idx].nextAt = Date.now() + n * 60000; } }
          saveSchedules(list);
          return json(res, 200, { schedule: list[idx] });
        }
        if (req.method === 'DELETE') {
          list.splice(idx, 1); saveSchedules(list);
          return json(res, 200, { ok: true });
        }
      }
    }

    const m = pathname.match(/^\/api\/chats\/([^/]+)(?:\/([a-z]+))?$/);
    if (m && validId(m[1])) {
      const id = m[1];
      const action = m[2];
      const meta = loadMeta(id);
      if (!meta) return json(res, 404, { error: 'chat not found' });

      if (!action && req.method === 'GET') {
        const since = Math.max(0, Number(url.searchParams.get('since') || 0));
        const { records, total } = readRecords(id, since);
        return json(res, 200, { meta, running: promptByChat.has(id), records, total });
      }

      if (!action && req.method === 'PATCH') {
        const body = await readBody(req);
        const runningNow = promptByChat.has(id);
        const wantsLive = body.model !== undefined || body.effort !== undefined || body.permissionMode !== undefined;
        if (runningNow && wantsLive) return json(res, 409, { error: 'the agent is still replying — settings can be changed after the reply' });
        const updated = { ...meta };
        if (body.name !== undefined) {
          const nm = String(body.name).trim();
          if (nm) { updated.name = nm; updated.nameAuto = false; }
        }
        if (body.model !== undefined) updated.model = String(body.model || '').trim() || undefined;
        if (body.effort !== undefined) updated.effort = ['off', 'low', 'medium', 'high', 'max'].includes(body.effort) ? body.effort : undefined;
        if (body.permissionMode !== undefined && ['yolo', 'accept-edits', 'dont-ask', 'plan', 'default'].includes(body.permissionMode)) updated.permissionMode = body.permissionMode;

        const entry = updated.acpSessionId ? sessionsById.get(updated.acpSessionId) : null;
        const liveEntry = entry && entry.client && entry.client.isAlive() ? entry : null;
        let modelConfigOptions = null;
        if (body.model !== undefined) {
          if (liveEntry && wantsLive) {
            const val = updated.model || defaultModel();
            if (val) {
              try {
                const rModel = await liveEntry.client.call('session/set_config_option', { sessionId: updated.acpSessionId, configId: 'model', value: val });
                if (rModel && Array.isArray(rModel.configOptions) && rModel.configOptions.length) {
                  liveEntry.configOptions = rModel.configOptions;
                  modelConfigOptions = rModel.configOptions;
                }
              } catch (e) { return json(res, 400, { error: e.message }); }
            }
          }
          const allowed = modelConfigOptions ? configEffortValues(modelConfigOptions) : modelEffortValues(updated.model);
          if (updated.effort && Array.isArray(allowed) && !allowed.includes(updated.effort)) updated.effort = undefined;
        }
        if (liveEntry && wantsLive) {
          const sid = updated.acpSessionId;
          const c = liveEntry.client;
          if (body.effort !== undefined) {
            let val = updated.effort;
            if (!val) {
              try {
                const cfg = JSON.parse(fs.readFileSync(path.join(HOME, '.commandcode', 'config.json'), 'utf8'));
                const modelKey = updated.model || cfg.model;
                val = cfg.reasoningEffort && modelKey ? cfg.reasoningEffort[modelKey] : null;
              } catch {}
            }
            if (val) {
              try { await c.call('session/set_config_option', { sessionId: sid, configId: 'effort', value: val }); }
              catch (e) {
                if (/Unknown effort/i.test(e.message || '')) {
                  updated.effort = undefined;
                } else return json(res, 400, { error: e.message });
              }
            }
          }
          if (body.permissionMode !== undefined) {
            try { await c.call('session/set_mode', { sessionId: sid, modeId: MODE_MAP[updated.permissionMode] || 'default' }); }
            catch (e) { return json(res, 400, { error: e.message }); }
          }
        }
        saveMeta(updated);
        return json(res, 200, { chat: updated });
      }

      if (!action && req.method === 'DELETE') {
        if (promptByChat.has(id)) return json(res, 409, { error: 'the agent is still working' });
        const entry = meta.acpSessionId ? sessionsById.get(meta.acpSessionId) : null;
        if (entry && entry.client && entry.client.isAlive()) {
          try { await entry.client.call('session/close', { sessionId: meta.acpSessionId }); } catch {}
          sessionsById.delete(meta.acpSessionId);
        }
        fileIndexCache.delete(id);
        fs.renameSync(chatDir(id), path.join(TRASH_DIR, `${id}-${Date.now()}`));
        return json(res, 200, { ok: true });
      }

      if (action === 'send' && req.method === 'POST') return await handleSend(req, res, id);
      if (action === 'fork' && req.method === 'POST') return await handleFork(req, res, id);
      if (action === 'regenerate' && req.method === 'POST') return await handleRegenerate(req, res, id);

      if (action === 'stop' && req.method === 'POST') {
        const ctx = promptByChat.get(id);
        if (ctx && ctx.client && ctx.client.isAlive()) {
          try { ctx.client.notify('session/cancel', { sessionId: ctx.sessionId }); } catch {}
        }
        return json(res, 200, { ok: true, running: !!ctx });
      }

      if (action === 'interaction' && req.method === 'POST') {
        const body = await readBody(req);
        const r = resolveInteraction(id, String(body.id || ''), body.optionId ? String(body.optionId) : null);
        if (!r.ok) return json(res, 409, { error: r.error });
        return json(res, 200, { ok: true });
      }

      if (action === 'options' && req.method === 'GET') {
        try {
          const { sessionId, client } = await queueSetup(id, async () => {
            const r = await ensureSession(meta);
            if (!promptByChat.has(id)) await applySettings(meta, r.sessionId, r.client, []);
            return r;
          });
          const e = sessionsById.get(sessionId) || {};
          return json(res, 200, {
            configOptions: e.configOptions || [],
            modes: e.modes || null,
            commands: e.commands || [],
            plan: e.plan || null,
            usage: e.usage || null,
            title: e.title || null,
            effort: meta.effort || null,
          });
        } catch (e) {
          return json(res, 200, { configOptions: [], commands: [], error: e.message || String(e) });
        }
      }

      if (action === 'usage' && req.method === 'GET') {
        let turns = 0, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, durationMs = 0, cost = 0;
        let used = null, size = null, costObj = null;
        let lines = [];
        try { lines = fs.readFileSync(eventsPath(id), 'utf8').split('\n').filter(Boolean); } catch {}
        for (const line of lines) {
          let r; try { r = JSON.parse(line); } catch { continue; }
          if (r.kind === 'usage') {
            if (r.used != null) used = r.used;
            if (r.size != null) size = r.size;
            if (r.cost && typeof r.cost.amount === 'number') { costObj = r.cost; cost = r.cost.amount; }
          } else if (r.kind === 'cmdc' && r.payload && r.payload.type === 'result' && r.payload.usage) {
            turns++;
            inputTokens += r.payload.usage.inputTokens || 0;
            outputTokens += r.payload.usage.outputTokens || 0;
            cacheReadTokens += r.payload.usage.cacheReadTokens || 0;
            durationMs += r.payload.durationMs || 0;
          }
        }
        return json(res, 200, {
          chatId: id, name: meta.name,
          used, size, cost, costCurrency: costObj && costObj.currency ? costObj.currency : 'USD',
          turns, inputTokens, outputTokens, cacheReadTokens, durationMs,
          model: meta.model || defaultModel(), effort: meta.effort || null,
          permissionMode: meta.permissionMode || null,
        });
      }

      if (action === 'git' && req.method === 'GET') {
        if (!fs.existsSync(meta.cwd)) return json(res, 400, { error: 'project folder not found' });
        const br = await gitAsync(meta.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
        if (!br.ok) return json(res, 200, { repo: false, error: br.stderr || br.out });
        const st = await gitAsync(meta.cwd, ['status', '--porcelain=v1', '-b']);
        const lines = st.stdout.split(/\r?\n/).filter(Boolean);
        let branch = br.out.trim(), upstream = null, ahead = 0, behind = 0;
        const files = [];
        for (const line of lines) {
          if (line.startsWith('## ')) {
            const m = line.match(/^## ([^.\s]+)(?:\.\.\.(\S+))?(?: \[(ahead (\d+))?(?:, )?(behind (\d+))?\])?/);
            if (m) { branch = m[1]; upstream = m[2] || null; ahead = Number(m[4] || 0); behind = Number(m[5] || 0); }
            continue;
          }
          const xy = line.slice(0, 2);
          let p = line.slice(3).trim();
          const arrow = p.indexOf(' -> ');
          if (arrow >= 0) p = p.slice(arrow + 4);
          if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
          files.push({ status: xy, path: p });
        }
        return json(res, 200, { repo: true, branch, upstream, ahead, behind, files, clean: files.length === 0 });
      }

      if (action === 'gitdiff' && req.method === 'GET') {
        const rel = String(url.searchParams.get('path') || '').trim();
        if (!rel) return json(res, 400, { error: 'path is required' });
        const abs = path.resolve(meta.cwd, rel);
        if (!abs.startsWith(path.resolve(meta.cwd))) return json(res, 400, { error: 'invalid path' });
        let diff = (await gitAsync(meta.cwd, ['diff', 'HEAD', '--no-color', '--', rel])).stdout;
        if (!diff.trim()) diff = (await gitAsync(meta.cwd, ['diff', '--no-color', '--', rel])).stdout;
        if (!diff.trim() && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const st = (await gitAsync(meta.cwd, ['status', '--porcelain=v1', '--', rel])).stdout.trim();
          if (st.startsWith('??') || st.startsWith('A')) {
            try {
              const content = fs.readFileSync(abs, 'utf8');
              if (content.length < 200000) {
                const n = content.split(/\r?\n/).length;
                diff = '--- /dev/null\n+++ b/' + rel + '\n@@ -0,0 +1,' + n + ' @@\n' + content.split(/\r?\n/).map((l) => '+' + l).join('\n');
              }
            } catch {}
          }
        }
        return json(res, 200, { diff });
      }

      if (action === 'gitcommit' && req.method === 'POST') {
        const body = await readBody(req);
        const message = String(body.message || '').trim();
        if (!message) return json(res, 400, { error: 'commit message is required' });
        const root = await gitAsync(meta.cwd, ['rev-parse', '--is-inside-work-tree']);
        if (!root.ok) return json(res, 400, { error: 'not a git repository' });
        if (body.addAll !== false) {
          const add = await gitAsync(meta.cwd, ['add', '-A']);
          if (!add.ok) return json(res, 400, { error: add.stderr || add.out });
        }
        const r = await gitAsync(meta.cwd, ['commit', '-m', message]);
        if (!r.ok) return json(res, 400, { error: (r.stdout || r.stderr || r.out).slice(0, 2000) });
        return json(res, 200, { ok: true, out: r.out });
      }

      if (action === 'tree' && req.method === 'GET') {
        const rel = String(url.searchParams.get('path') || '').replace(/\\/g, '/');
        const root = path.resolve(meta.cwd);
        const dir = path.resolve(root, rel || '.');
        if (dir !== root && !dir.startsWith(root + path.sep)) return json(res, 400, { error: 'invalid path' });
        let ents;
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); }
        catch (e) { return json(res, 400, { error: 'cannot open the folder: ' + e.message }); }
        const entries = ents.filter((e) => e.name !== '.git').map((e) => {
          let size = 0;
          if (e.isFile()) { try { size = fs.statSync(path.join(dir, e.name)).size; } catch {} }
          return { name: e.name, dir: e.isDirectory(), size };
        }).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name)).slice(0, 800);
        const relOut = path.relative(root, dir).replace(/\\/g, '/');
        return json(res, 200, { path: relOut, entries });
      }

      if (action === 'file' && req.method === 'GET') {
        const rel = String(url.searchParams.get('path') || '').replace(/\\/g, '/');
        if (!rel) return json(res, 400, { error: 'path is required' });
        const root = path.resolve(meta.cwd);
        const abs = path.resolve(root, rel);
        if (abs !== root && !abs.startsWith(root + path.sep)) return json(res, 400, { error: 'invalid path' });
        let st; try { st = fs.statSync(abs); } catch { return json(res, 404, { error: 'file not found' }); }
        if (!st.isFile()) return json(res, 400, { error: 'not a file' });
        if (st.size > 600 * 1024) return json(res, 400, { error: 'file is larger than 600 KB — open it in an editor' });
        try {
          const buf = fs.readFileSync(abs);
          if (buf.includes(0)) return json(res, 400, { error: 'looks like a binary file' });
          return json(res, 200, { path: rel, size: st.size, text: buf.toString('utf8') });
        } catch (e) { return json(res, 400, { error: e.message }); }
      }

      if (action === 'files' && req.method === 'GET') {
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        if (!fs.existsSync(meta.cwd)) return json(res, 200, { files: [] });
        const all = listProjectFiles(meta);
        let files;
        if (!q) files = all.slice(0, 40);
        else {
          const scored = [];
          for (const f of all) {
            const lf = f.toLowerCase();
            const idx = lf.lastIndexOf(q);
            if (idx < 0) continue;
            const base = lf.slice(lf.lastIndexOf('/') + 1);
            let score = idx + f.length * 0.01;
            if (base.startsWith(q)) score -= 100;
            scored.push({ f, score });
          }
          scored.sort((a, b) => a.score - b.score);
          files = scored.slice(0, 30).map((s) => s.f);
        }
        return json(res, 200, { files });
      }
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: e.message || String(e) });
    else { try { res.end(); } catch {} }
  }
});

process.on('uncaughtException', (e) => { console.error('uncaught:', e); });
process.on('unhandledRejection', (e) => {
  // A timed-out/aborted upstream fetch can reject after the handler already returned.
  if (e && e.name === 'TimeoutError') return;
  console.error('unhandled:', e);
});

function lanAddresses() {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const ni of ifs[name] || []) {
        if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
      }
    }
  } catch {}
  return out;
}

function openBrowser(url) {
  try {
    let cmd, args;
    if (process.platform === 'win32') { cmd = 'cmd'; args = ['/c', 'start', '', url]; }
    else if (process.platform === 'darwin') { cmd = 'open'; args = [url]; }
    else { cmd = 'xdg-open'; args = [url]; }
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {}
}
function cmpVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number), pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x - y; }
  return 0;
}
async function checkForUpdates() {
  try {
    const res = await fetch(UPDATE_URL, { signal: AbortSignal.timeout(2500), headers: { Accept: 'application/json' } });
    if (!res.ok) return;
    const j = await res.json();
    const latest = j && j.version;
    if (latest) LATEST_VERSION = latest;
    if (latest && cmpVersions(latest, WEB_VERSION) > 0) {
      console.log('');
      console.log('Update available: cmdc-web ' + WEB_VERSION + ' -> ' + latest);
      console.log('  npm install -g cmdc-web@latest');
    }
  } catch {}
}

server.listen(PORT, HOST, () => {
  if (WARM_SETTINGS) setTimeout(() => { warmSettingsCache().catch(() => {}); }, 1200);
  assignProjectsToChats();
  setInterval(() => { tickSchedules().catch(() => {}); }, 30 * 1000);
  setTimeout(() => { tickSchedules().catch(() => {}); }, 3000);
  setInterval(() => { tickTranscriptSync().catch(() => {}); }, 2000);
  setTimeout(() => { tickTranscriptSync().catch(() => {}); }, 1500);
  setInterval(tickAcpIdle, ACP_IDLE_CHECK_MS);

  const tty = !!process.stdout.isTTY;
  const paint = (code, text) => tty ? '\u001b[' + code + 'm' + text + '\u001b[0m' : text;
  const bold = (t) => paint('1', t);
  const dim = (t) => paint('2', t);
  const accent = (t) => paint('38;5;111', t);
  let cmdcVersion = '';
  try {
    const pkgPath = path.join(path.dirname(CMDC_ENTRY), '..', 'package.json');
    cmdcVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '';
  } catch {}
  let chatCount = 0, projCount = 0;
  try { chatCount = fs.readdirSync(CHATS_DIR).filter(validId).length; } catch {}
  try { projCount = loadProjects().length; } catch {}
  let extraHosts = 0;
  try { extraHosts = loadExtraHosts().length; } catch {}
  const line = dim('─'.repeat(58));
  const rows = [
    '',
    '  ' + bold(accent('cmdc web')) + dim('  ·  web UI for Command Code'),
    line,
    '  ' + bold('Local    : ') + accent('http://127.0.0.1:' + PORT),
    ...lanAddresses().map((ip) => '  ' + bold('Network  : ') + accent('http://' + ip + ':' + PORT)),
    '  ' + bold('Token    : ') + dim('configured (' + (TOKEN_SOURCE || '?') + ')'),
    '  ' + bold('cmdc     : ') + (cmdcVersion ? 'v' + cmdcVersion + '  ' : '') + dim(CMDC_ENTRY),
    '  ' + bold('Data     : ') + STATE_DIR,
    '  ' + bold('Chats    : ') + chatCount + '  ·  projects: ' + projCount + '  ·  servers: local' + (extraHosts ? ' + ' + extraHosts : ''),
    line,
    dim('  Interface: open the link in a browser and enter the token.  Stop: Ctrl+C or stop the service.'),
    '',
  ];
  for (const r of rows) console.log(r);
  if (extraHosts) {
    try { for (const h of loadExtraHosts()) console.log(dim('  host: ') + h.name + dim(' -> ') + h.url); } catch {}
  }
  console.log(`cmdc-web (ACP v2) listening on http://${HOST}:${PORT}`);
  console.log(`token: configured (source: ${TOKEN_SOURCE})`);
  console.log(`cmdc entry: ${CMDC_ENTRY}`);
  if (OPEN_ON_START) openBrowser('http://127.0.0.1:' + PORT + '/');
  if (!NO_UPDATE_CHECK) checkForUpdates();
});
