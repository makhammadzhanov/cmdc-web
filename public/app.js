import ru from './locales/ru.js';
import en from './locales/en.js';
import serverErrorsRu from './locales/server-errors.ru.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const LANGS = { ru, en };
const LANG = (() => {
  try {
    const saved = localStorage.getItem('cmdc_lang');
    if (saved === 'en' || saved === 'ru') return saved;
  } catch {}
  try {
    const nav = String((navigator.languages && navigator.languages[0]) || navigator.language || '').toLowerCase();
    return nav.startsWith('ru') ? 'ru' : 'en';
  } catch { return 'ru'; }
})();
const STRINGS = LANGS[LANG] || ru;

function localizeServerError(message) {
  const msg = String(message || '');
  if (LANG !== 'ru') return msg;
  for (const [re, repl] of serverErrorsRu) if (re.test(msg)) return msg.replace(re, repl);
  return msg;
}

function t(key, vars) {
  let s = STRINGS[key];
  if (s == null) s = ru[key];
  if (s == null) s = key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));
  return s;
}

function applyStaticI18n() {
  document.documentElement.lang = LANG;
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-title]')) el.setAttribute('title', t(el.dataset.i18nTitle));
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder));
  for (const el of document.querySelectorAll('[data-i18n-aria-label]')) el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel));
}
applyStaticI18n();

function hostDisplayName(h) {
  return h && h.local ? t('thisPC') : (h ? h.name : '');
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

let token = localStorage.getItem('cmdc_web_token') || '';
let chats = [];
let hosts = [];
let currentHost = localStorage.getItem('cmdc_host') || 'local';
let projects = [];
let collapsedProjects = new Set((() => { try { return JSON.parse(localStorage.getItem('cmdc_collapsed_projects') || '[]'); } catch { return []; } })());
let lastProjectId = localStorage.getItem('cmdc_last_project') || '';
let currentChatId = null;
let meta = null;
let msgs = [];
let running = false;
let streaming = false;
let total = 0;
let pollTimer = null;
let renderScheduled = false;
let streamEl = null;
let msgNodes = [];
let messagesMode = '';
let editingMsg = -1;
let msgMenuEl = null;
let renderStart = 0;
let renderedStart = -1;
let earlierEl = null;
let earlierGuardUntil = 0;
let pendingScrollAnchor = null;
const RENDER_PAGE = 40;
const RENDER_INITIAL = 80;
const TOOL_TEXT_LIMIT = 6000;

let modelsData = null;
let effortChoices = ['off', 'low', 'high', 'max'];
let sessionCommands = [];
let ctxUsage = null;
let planEntries = null;
let planHistory = [];
let planEdits = {};
let planCollapsed = false;

let pendingAttachments = []; // { kind:'image'|'resource', name, mimeType, data?, preview?, text? }
let popupKind = null; // 'slash' | 'file'
let popupItems = [];
let popupIndex = 0;
let popupStart = 0;
let fileQueryTimer = null;
let lastFileQuery = '';
let watcherTimer = null;
let sidebarSig = '';
let lastChatSnap = {};
let findQuery = '';
let findHits = [];
let findIndex = -1;
let scrollAtBottom = true;
let bottomMsgCount = 0;
let scrollToBottomUntil = 0;

// ---------- notification helpers ----------
function seenMap() { try { return JSON.parse(localStorage.getItem('cmdc_seen') || '{}'); } catch { return {}; } }
function saveSeen(map) { try { localStorage.setItem('cmdc_seen', JSON.stringify(map)); } catch {} }
function markSeen(id) {
  if (!id) return;
  const map = seenMap();
  map[currentHost + ':' + id] = Date.now();
  saveSeen(map);
}
function notify(title, body) {
  try {
    if (Notification.permission !== 'granted') return;
    if (localStorage.getItem('cmdc_notify') === 'off') return;
    new Notification(title, { body, tag: 'cmdc-web' });
  } catch {}
}
function updateNotifyBtn() {
  const b = $('#notifyBtn');
  if (!b) return;
  const on = Notification.permission === 'granted' && localStorage.getItem('cmdc_notify') !== 'off';
  b.textContent = on ? '🔔' : '🔕';
  b.title = on ? t('notificationsEnabled') : t('enableNotifications');
}
$('#notifyBtn').onclick = async () => {
  try {
    if (Notification.permission === 'default') await Notification.requestPermission();
    const on = Notification.permission === 'granted' && localStorage.getItem('cmdc_notify') !== 'off';
    localStorage.setItem('cmdc_notify', on ? 'off' : 'on');
    updateNotifyBtn();
    toast(on ? t('notificationsDisabled') : (Notification.permission === 'granted' ? t('notificationsEnabled') : t('browserDeniedNotification')));
  } catch {}
};
function updateTitle() {
  const runningIds = new Set();
  for (const c of chats) if (c.running) runningIds.add(c.id);
  if (running && currentChatId) runningIds.add(currentChatId);
  document.title = (runningIds.size ? '● ' + runningIds.size + ' · ' : '') + 'cmdc web';
}

// ---------- utils ----------
let toastTimer = null;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
function shortModel(m) { if (!m) return 'default'; const p = String(m).split('/'); return p[p.length - 1]; }
function fmtTok(n) {
  if (n == null) return '0';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}
function timeAgo(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return t('justNow');
  const m = Math.round(s / 60);
  if (m < 60) return m + t('m');
  const h = Math.round(m / 60);
  if (h < 24) return h + t('h');
  const d = Math.round(h / 24);
  if (d < 30) return d + t('d');
  return new Date(ts).toLocaleDateString(LANG === 'en' ? 'en-US' : 'ru-RU', { day: 'numeric', month: 'short' });
}

// ---------- api ----------
async function api(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (token) headers['X-Auth-Token'] = token;
  if (opts.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { ...opts, headers, cache: 'no-store' });
  if (res.status === 401) { showAuth(); throw new Error(t('tokenRequired')); }
  if (!res.ok) {
    let msg = 'HTTP ' + res.status;
    try { const j = await res.json(); if (j.error) msg = j.error; } catch {}
    throw new Error(localizeServerError(msg));
  }
  return res.json();
}
function hp(path) { return '/api/h/' + encodeURIComponent(currentHost) + path; }
function hapi(path, opts) { return api(hp(path), opts); }

function showAuth() {
  $('#authModal').classList.add('show');
  $('#authErr').textContent = '';
  setTimeout(() => $('#authToken').focus(), 50);
}
$('#authSave').onclick = async () => {
  const t = $('#authToken').value.trim();
  if (!t) return;
  token = t;
  localStorage.setItem('cmdc_web_token', t);
  $('#authModal').classList.remove('show');
  await boot();
};
$('#authToken').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#authSave').click(); });

// ---------- markdown ----------
const CODE_KW = {
  js: new Set('const let var function return if else for while do switch case break continue new class extends import from export default async await try catch finally throw typeof instanceof in of this null undefined true false void delete yield static get set super interface type enum implements public private protected readonly as keyof namespace declare'.split(' ')),
  py: new Set('def class return if elif else for while in not and or is None True False import from as try except finally with lambda yield async await pass break continue raise global nonlocal assert del'.split(' ')),
  json: new Set('true false null'.split(' ')),
  sh: new Set('if then else elif fi for in do done while case esac function export local echo cd exit return set unset source alias sudo'.split(' ')),
  go: new Set('package import func var const type struct interface return if else for range switch case break continue defer go map chan select nil true false'.split(' ')),
  rust: new Set('fn let mut const static struct enum impl trait pub use mod match if else for while loop return break continue async await move ref self Self Some None Ok Err true false'.split(' ')),
  sql: new Set('SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE JOIN LEFT RIGHT INNER ON GROUP BY ORDER LIMIT OFFSET AS AND OR NOT NULL CREATE TABLE ALTER DROP'.split(' ')),
  c: new Set('int char float double void long short unsigned signed struct union enum typedef const static return if else for while do switch case break continue sizeof include define true false new delete class public private protected virtual override async await try catch throw bool string auto namespace using'.split(' ')),
  ruby: new Set('def end class module if elsif else unless while do return require attr_accessor puts true false nil self yield begin rescue ensure raise'.split(' ')),
  lua: new Set('function end local if then else elseif for in do while repeat until return true false nil and or not break'.split(' ')),
  ps: new Set('function param begin end process if else elseif foreach for while switch return try catch finally throw break continue $TRUE $FALSE $NULL'.split(' ')),
  r: new Set('function if else for while repeat return library require TRUE FALSE NULL NA break next'.split(' ')),
  perl: new Set('my our sub if elsif else unless while for foreach return use package require last next die warn print'.split(' ')),
  docker: new Set('FROM RUN CMD COPY ADD ENV EXPOSE WORKDIR ENTRYPOINT VOLUME USER ARG LABEL HEALTHCHECK SHELL AS'.split(' ')),
  yml: new Set('true false null yes no on off'.split(' ')),
};
function codeLangInfo(lang) {
  const l = String(lang || '').trim().toLowerCase();
  if (/^(js|javascript|jsx|mjs|cjs|ts|typescript|tsx)$/.test(l)) return { line: '//', block: ['/*', '*/'], template: true, kw: CODE_KW.js };
  if (/^(py|python)$/.test(l)) return { line: '#', block: null, template: false, kw: CODE_KW.py };
  if (/^(json|jsonc)$/.test(l)) return { line: null, block: null, template: false, kw: CODE_KW.json };
  if (/^(sh|bash|zsh|shell|console|fish)$/.test(l)) return { line: '#', block: null, template: false, kw: CODE_KW.sh };
  if (/^(yml|yaml|toml|ini)$/.test(l)) return { line: '#', block: null, template: false, kw: CODE_KW.yml };
  if (/^(rb|ruby)$/.test(l)) return { line: '#', block: null, template: false, kw: CODE_KW.ruby };
  if (/^(lua)$/.test(l)) return { line: '--', block: ['--[[', ']]'], template: false, kw: CODE_KW.lua };
  if (/^(ps1|powershell|pwsh)$/.test(l)) return { line: '#', block: ['<#', '#>'], template: false, kw: CODE_KW.ps, ci: true };
  if (/^(r)$/.test(l)) return { line: '#', block: null, template: false, kw: CODE_KW.r };
  if (/^(pl|perl|pm)$/.test(l)) return { line: '#', block: null, template: false, kw: CODE_KW.perl };
  if (/^(dockerfile|docker)$/.test(l)) return { line: '#', block: null, template: false, kw: CODE_KW.docker, ci: true };
  if (/^(env|properties|conf|cfg)$/.test(l)) return { line: '#', block: null, template: false, kw: new Set() };
  if (/^(css|scss|less)$/.test(l)) return { line: null, block: ['/*', '*/'], template: false, kw: new Set() };
  if (/^(html|xml|svg)$/.test(l)) return { line: null, block: ['<!--', '-->'], template: false, kw: new Set() };
  if (/^(go|golang)$/.test(l)) return { line: '//', block: ['/*', '*/'], template: true, kw: CODE_KW.go };
  if (/^(rs|rust)$/.test(l)) return { line: '//', block: ['/*', '*/'], template: false, kw: CODE_KW.rust };
  if (l === 'sql') return { line: '--', block: ['/*', '*/'], template: false, kw: CODE_KW.sql, ci: true };
  if (/^(c|cpp|c\+\+|h|hpp|cs|csharp|java|kotlin|kt|swift|php|scala|dart)$/.test(l)) return { line: '//', block: ['/*', '*/'], template: false, kw: CODE_KW.c };
  return { line: null, block: null, template: false, kw: new Set() };
}
function highlightCode(code, lang) {
  const raw = String(code || '');
  const info = codeLangInfo(lang);
  let out = '', i = 0;
  while (i < raw.length) {
    if (info.line && raw.startsWith(info.line, i)) {
      let end = raw.indexOf('\n', i);
      if (end < 0) end = raw.length;
      out += '<span class="tok-com">' + esc(raw.slice(i, end)) + '</span>';
      i = end;
      continue;
    }
    if (info.block && raw.startsWith(info.block[0], i)) {
      let end = raw.indexOf(info.block[1], i + info.block[0].length);
      end = end < 0 ? raw.length : end + info.block[1].length;
      out += '<span class="tok-com">' + esc(raw.slice(i, end)) + '</span>';
      i = end;
      continue;
    }
    const ch = raw[i];
    if (ch === '"' || ch === "'" || (ch === '`' && info.template)) {
      let j = i + 1;
      while (j < raw.length) {
        if (raw[j] === '\\') { j += 2; continue; }
        if (raw[j] === ch) { j++; break; }
        if (raw[j] === '\n' && ch !== '`') break;
        j++;
      }
      out += '<span class="tok-str">' + esc(raw.slice(i, j)) + '</span>';
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(raw[i - 1]))) {
      const m = raw.slice(i).match(/^0[xX][0-9a-fA-F_]+|^0[bB][01_]+|^\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?/);
      if (m) {
        out += '<span class="tok-num">' + esc(m[0]) + '</span>';
        i += m[0].length;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < raw.length && /[\w$]/.test(raw[j])) j++;
      const word = raw.slice(i, j);
      if (info.kw.has(info.ci ? word.toUpperCase() : word)) out += '<span class="tok-kw">' + esc(word) + '</span>';
      else out += esc(word);
      i = j;
      continue;
    }
    out += esc(ch);
    i++;
  }
  return out;
}
let codeWrap = false;
try { codeWrap = localStorage.getItem('cmdc_codewrap') === '1'; } catch {}
function diffCodeHtml(code) {
  return String(code || '').split('\n').map((l) => {
    let cls = '';
    if (/^(\+\+\+|---|@@|diff |index )/.test(l)) cls = 'ctx';
    else if (l.startsWith('+')) cls = 'a';
    else if (l.startsWith('-')) cls = 'd';
    return '<span class="dl' + (cls ? ' ' + cls : '') + '">' + esc(l) + '</span>';
  }).join('');
}
function codeBlockHtml(entry) {
  const lang = String(entry.lang || '').trim().slice(0, 24) || 'text';
  const code = entry.code || '';
  const isDiff = /^(diff|patch)$/i.test(lang);
  const body = isDiff ? diffCodeHtml(code) : highlightCode(code, lang);
  return '<div class="code-wrap' + (codeWrap ? ' wrap' : '') + '"><div class="code-head"><span class="code-lang">' + esc(lang) + '</span><span class="code-actions"><button type="button" class="code-btn" data-wrap-code="1" title="' + esc(t('wrapLines')) + '">↵ ' + esc(t('wrapLines')) + '</button><button type="button" class="code-copy" data-copy-code="1">⧉ ' + esc(t('copy')) + '</button></span></div><pre class="code"><code>' + body + '</code></pre></div>';
}
function splitTableRow(line) {
  let s = String(line || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}
function isTableSep(line) {
  const s = String(line || '').trim();
  if (!s.includes('-') || !s.includes('|')) return false;
  return /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(s);
}
function buildListHtml(items, inline) {
  let pos = 0;
  const taskRe = /^\[([ xX])\]\s+(.*)$/;
  const itemInner = (text) => {
    const tm = text.match(taskRe);
    if (tm) {
      const done = tm[1].toLowerCase() === 'x';
      return { cls: ' class="task' + (done ? ' done' : '') + '"', html: '<label class="md-task"><input type="checkbox" disabled' + (done ? ' checked' : '') + '><span>' + inline(tm[2]) + '</span></label>' };
    }
    return { cls: '', html: inline(text) };
  };
  const build = (minIndent) => {
    const ordered = items[pos].ordered;
    let html = ordered ? '<ol>' : '<ul>';
    while (pos < items.length && items[pos].indent >= minIndent) {
      const it = items[pos];
      pos++;
      const inner = itemInner(it.text);
      html += '<li' + inner.cls + '>' + inner.html;
      if (pos < items.length && items[pos].indent > it.indent) html += build(items[pos].indent);
      html += '</li>';
    }
    return html + (ordered ? '</ol>' : '</ul>');
  };
  return build(items[0].indent);
}
function md(src) {
  const codes = [];
  let s = String(src ?? '');
  s = s.replace(/```([^\n]*)\n?([\s\S]*?)```/g, (_, info, code) => {
    const lang = String(info || '').trim().split(/\s+/)[0].replace(/[^\w#+.-]+/g, '').slice(0, 24);
    codes.push({ lang, code: code.replace(/\n$/, '') });
    return '\u0000' + (codes.length - 1) + '\u0000';
  });
  const inline = (t) => esc(t)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  const lines = s.split('\n');
  let out = '', para = [];
  const flushPara = () => { if (para.length) { out += '<p>' + para.map(inline).join('<br>') + '</p>'; para = []; } };
  const listRe = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    const ph = t.match(/^\u0000(\d+)\u0000$/);
    if (ph) { flushPara(); out += codeBlockHtml(codes[+ph[1]]); continue; }
    if (!t) { flushPara(); continue; }
    const h = t.match(/^(#{1,4})\s+(.*)$/);
    if (h) { flushPara(); out += '<div class="md-h md-h' + h[1].length + '">' + inline(h[2]) + '</div>'; continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { flushPara(); out += '<hr>'; continue; }
    if (t.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flushPara();
      const head = splitTableRow(t);
      const sep = splitTableRow(lines[i + 1]);
      const aligns = head.map((_, k) => {
        const c = sep[k] || '';
        if (/^:-+:$/.test(c)) return 'center';
        if (/-+:$/.test(c)) return 'right';
        if (/^:-+/.test(c)) return 'left';
        return '';
      });
      i++;
      let html = '<div class="md-table-wrap"><table class="md-table"><thead><tr>' + head.map((c, k) => '<th' + (aligns[k] ? ' style="text-align:' + aligns[k] + '"' : '') + '>' + inline(c) + '</th>').join('') + '</tr></thead><tbody>';
      while (i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].includes('|')) {
        i++;
        const cells = splitTableRow(lines[i]);
        html += '<tr>' + head.map((_, k) => '<td' + (aligns[k] ? ' style="text-align:' + aligns[k] + '"' : '') + '>' + inline(cells[k] || '') + '</td>').join('') + '</tr>';
      }
      out += html + '</tbody></table></div>';
      continue;
    }
    if (listRe.test(raw)) {
      flushPara();
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(listRe);
        if (!m) break;
        items.push({ indent: m[1].replace(/\t/g, '    ').length, ordered: /\d/.test(m[2]), text: m[3] });
        i++;
      }
      i--;
      out += buildListHtml(items, inline);
      continue;
    }
    const bq = raw.match(/^\s*>\s?(.*)$/);
    if (bq) {
      flushPara();
      const q = [bq[1]];
      while (i + 1 < lines.length) {
        const m2 = lines[i + 1].match(/^\s*>\s?(.*)$/);
        if (!m2) break;
        q.push(m2[1]); i++;
      }
      out += '<blockquote>' + q.map(inline).join('<br>') + '</blockquote>';
      continue;
    }
    para.push(raw);
  }
  flushPara();
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => codeBlockHtml(codes[+i]));
  return out;
}

// ---------- reducer ----------
function curAssistant() {
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'assistant') return msgs[i];
  return null;
}
function findTool(id) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role !== 'assistant') continue;
    for (const b of m.blocks) if (b.type === 'tool' && b.id === id) return b;
  }
  return null;
}

function applyRecord(rec) {
  if (!rec || !rec.kind) return;
  if (rec.kind === 'user') { msgs.push({ role: 'user', text: rec.text || '', attachments: rec.attachments || [] }); return; }
  if (rec.kind === 'error') { msgs.push({ role: 'error', text: rec.message || t('error') }); return; }
  if (rec.kind === 'commands') { sessionCommands = Array.isArray(rec.commands) ? rec.commands : []; return; }
  if (rec.kind === 'usage') { ctxUsage = { used: rec.used, size: rec.size, cost: rec.cost }; renderMeter(); return; }
  if (rec.kind === 'plan') {
    planEntries = Array.isArray(rec.entries) ? rec.entries : null;
    pushPlanSnapshot(planEntries, rec.ts);
    renderPlan();
    return;
  }
  if (rec.kind === 'mode') {
    if (meta) { meta.permissionMode = rec.mode; updateHeader(); }
    return;
  }
  if (rec.kind === 'title') {
    if (meta) {
      meta.sessionTitle = rec.title;
      if (rec.name) { meta.name = rec.name; if (chats) { const c = chats.find((x) => x.id === meta.id); if (c) c.name = rec.name; } }
      updateHeader(); renderSidebar();
    }
    return;
  }
  if (rec.kind === 'user_attachments') {
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user') { msgs[i].attachments = rec.attachments || []; break; }
    }
    return;
  }
  if (rec.kind === 'interaction') {
    let a = curAssistant();
    if (!a) { msgs.push({ role: 'assistant', blocks: [], done: false }); a = curAssistant(); }
    a.blocks.push({ type: 'interaction', id: rec.id, toolCall: rec.toolCall || {}, options: rec.options || [], resolved: false, outcome: null, chosen: null, sending: false });
    return;
  }
  if (rec.kind === 'interaction_resolved') {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role !== 'assistant') continue;
      for (let j = m.blocks.length - 1; j >= 0; j--) {
        const b = m.blocks[j];
        if (b.type === 'interaction' && b.id === rec.id) {
          b.resolved = true; b.sending = false; b.outcome = rec.outcome;
          b.chosen = rec.name || (rec.outcome === 'cancelled' ? t('cancelled') : (rec.outcome === 'selected' ? t('selected') : ''));
          return;
        }
      }
    }
    return;
  }
  if (rec.kind === 'cmdc') {
    const p = rec.payload || {};
    if (p.type === 'result') {
      if (p.subtype === 'error' && p.error) msgs.push({ role: 'error', text: String(p.error) });
      const a = curAssistant();
      if (a) {
        const u = p.usage || {};
        a.stats = '↑' + fmtTok(u.inputTokens) + ' ↓' + fmtTok(u.outputTokens)
          + (p.durationMs ? ' · ' + (p.durationMs / 1000).toFixed(1) + ' ' + t('s') : '');
      }
      return;
    }
    if (p.type !== 'event' || !p.event) return;
    const ev = p.event;
    switch (ev.type) {
      case 'turn_start': msgs.push({ role: 'assistant', blocks: [], done: false }); break;
      case 'thinking_start': { const a = curAssistant(); if (a) a.blocks.push({ type: 'thinking', text: '', open: false }); break; }
      case 'thinking_delta': {
        const a = curAssistant(); if (!a) break;
        let b = a.blocks[a.blocks.length - 1];
        if (!b || b.type !== 'thinking') { b = { type: 'thinking', text: '', open: false }; a.blocks.push(b); }
        b.text += ev.delta || '';
        break;
      }
      case 'text_delta': {
        const a = curAssistant(); if (!a) break;
        let b = a.blocks[a.blocks.length - 1];
        if (!b || b.type !== 'text') { b = { type: 'text', text: '' }; a.blocks.push(b); }
        b.text += ev.delta || '';
        break;
      }
      case 'tool_queued': {
        const a = curAssistant(); if (!a) break;
        a.blocks.push({ type: 'tool', id: ev.toolCallId, name: ev.toolName || 'tool', input: ev.input || {}, status: 'queued', result: '', open: false, diffs: ev.diffs || [] });
        break;
      }
      case 'tool_diffs': { const t = findTool(ev.toolCallId); if (t) t.diffs = ev.diffs || []; break; }
      case 'tool_running': { const t = findTool(ev.toolCallId); if (t) t.status = 'running'; break; }
      case 'tool_completed': {
        const t = findTool(ev.toolCallId);
        if (t) {
          t.status = 'done';
          if (ev.diffs && ev.diffs.length) t.diffs = ev.diffs;
          t.result = Array.isArray(ev.result) ? ev.result.map((r) => r.text || '').join('\n') : (ev.result ? String(ev.result) : '');
          const inp = t.input || {};
          const isTasteTool = /taste_file/i.test(t.name || ev.toolName || '') || /^taste$/i.test(t.name || '') || (typeof inp.instruction === 'string' && /taste/i.test(t.name || '')) || (typeof inp.path === 'string' && /taste\.md$/i.test(inp.path) && /write|edit/i.test(t.name || ''));
          if (isTasteTool) {
            const a = curAssistant();
            if (a) {
              if (!a.tasteNotes) a.tasteNotes = [];
              const snip = String(inp.new_text || inp.content || inp.instruction || '').replace(/\s+/g, ' ').slice(0, 140);
              const pth = inp.path || 'taste.md';
              if (!a.tasteNotes.some((x) => x.path === pth && x.snip === snip)) a.tasteNotes.push({ path: pth, snip });
            }
          }
        }
        break;
      }
      case 'turn_end': { const a = curAssistant(); if (a) a.done = true; break; }
    }
  }
}

function assetUrl(host, chatId, file) {
  return '/api/h/' + encodeURIComponent(host) + '/chats/' + chatId + '/uploads/' + encodeURIComponent(file);
}
function attachmentsHtml(m) {
  const atts = m.attachments || [];
  if (!atts.length) return '';
  return '<div class="att">' + atts.map((a) => {
    if (a.kind === 'image' && a.file) {
      const url = assetUrl(currentHost, currentChatId, a.file);
      return '<button class="att-thumb-btn" data-img="' + esc(url) + '" data-imgname="' + esc(a.name || 'image') + '" title="' + esc((a.name || 'image') + (a.path ? '\n' + a.path : '')) + '"><img class="att-thumb" src="' + esc(url) + '" alt="' + esc(a.name || '') + '" loading="lazy"></button>';
    }
    return '<span class="achip">' + (a.kind === 'image' ? '🖼 ' : '📄 ') + esc(a.name) + '</span>';
  }).join('') + '</div>';
}
let lightboxZoom = 1;
function applyLightboxZoom() {
  const img = $('#lightboxImg');
  const reset = $('#lightboxZoomReset');
  if (!img) return;
  if (lightboxZoom === 1) {
    img.style.width = '';
    img.style.maxWidth = '';
    img.style.maxHeight = '';
    img.style.height = '';
  } else {
    const w = img.naturalWidth || img.clientWidth || 800;
    img.style.maxWidth = 'none';
    img.style.maxHeight = 'none';
    img.style.width = Math.max(1, Math.round(w * lightboxZoom)) + 'px';
    img.style.height = 'auto';
  }
  if (reset) reset.textContent = Math.round(lightboxZoom * 100) + '%';
}
function setLightboxZoom(z) {
  lightboxZoom = Math.min(4, Math.max(0.5, z));
  applyLightboxZoom();
}
function openLightbox(url, name) {
  const img = $('#lightboxImg');
  lightboxZoom = 1;
  img.style.width = ''; img.style.maxWidth = ''; img.style.maxHeight = ''; img.style.height = '';
  img.src = url;
  img.alt = name || '';
  $('#lightboxCap').textContent = name || '';
  $('#lightboxOpen').href = url;
  const dl = $('#lightboxDownload');
  if (dl) { dl.href = url; dl.setAttribute('download', name || 'image'); }
  const reset = $('#lightboxZoomReset');
  if (reset) reset.textContent = '100%';
  const stage = $('#lightboxStage');
  if (stage) { stage.scrollTop = 0; stage.scrollLeft = 0; }
  $('#lightbox').classList.add('show');
}
$('#lightboxImg').addEventListener('load', () => { if (lightboxZoom !== 1) applyLightboxZoom(); });
$('#lightboxImg').addEventListener('dblclick', () => setLightboxZoom(lightboxZoom === 1 ? 2 : 1));
$('#lightboxZoomOut').onclick = (e) => { e.stopPropagation(); setLightboxZoom(lightboxZoom / 1.25); };
$('#lightboxZoomIn').onclick = (e) => { e.stopPropagation(); setLightboxZoom(lightboxZoom * 1.25); };
$('#lightboxZoomReset').onclick = (e) => { e.stopPropagation(); setLightboxZoom(1); };
$('#lightboxClose').onclick = () => $('#lightbox').classList.remove('show');
$('#lightbox').addEventListener('click', (e) => { if (e.target.id === 'lightbox' || e.target.classList.contains('lightbox-inner')) $('#lightbox').classList.remove('show'); });

// ---------- rendering ----------
function toolSummary(b) {
  const i = b.input || {};
  return i.file_path || i.path || i.command || i.pattern || i.query || i.url || (typeof i === 'object' ? JSON.stringify(i).slice(0, 140) : String(i));
}

function diffCounts(d) {
  let adds = 0, dels = 0;
  if (d.newText) adds = d.newText.split('\n').length;
  if (d.oldText) dels = d.oldText.split('\n').length;
  return { adds, dels };
}
let diffSplit = false;
try { diffSplit = localStorage.getItem('cmdc_diff_split') === '1'; } catch {}
function lcsDiffOps(a, b) {
  let pre = 0, suf = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const ops = [];
  for (let i = 0; i < pre; i++) ops.push(['=', a[i]]);
  const am = a.slice(pre, a.length - suf), bm = b.slice(pre, b.length - suf);
  if (am.length * bm.length > 400000) {
    for (const line of am) ops.push(['-', line]);
    for (const line of bm) ops.push(['+', line]);
  } else {
    const n = am.length, m = bm.length, w = m + 1;
    const dp = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = am[i] === bm[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) { ops.push(['=', am[i]]); i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { ops.push(['-', am[i]]); i++; }
      else { ops.push(['+', bm[j]]); j++; }
    }
    while (i < n) ops.push(['-', am[i++]]);
    while (j < m) ops.push(['+', bm[j++]]);
  }
  for (let i = a.length - suf; i < a.length; i++) ops.push(['=', a[i]]);
  return ops;
}
function opsToRows(ops) {
  const rows = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i][0] === '=') { rows.push({ l: { text: ops[i][1] }, r: { text: ops[i][1] } }); i++; continue; }
    const dels = [], adds = [];
    while (i < ops.length && ops[i][0] !== '=') { if (ops[i][0] === '-') dels.push(ops[i][1]); else adds.push(ops[i][1]); i++; }
    const n = Math.max(dels.length, adds.length);
    for (let k = 0; k < n; k++) {
      rows.push({ l: k < dels.length ? { text: dels[k], cls: 'd' } : null, r: k < adds.length ? { text: adds[k], cls: 'a' } : null });
    }
  }
  return rows;
}
function splitCell(side) {
  if (!side) return '<div class="sbs-cell empty"></div>';
  return '<div class="sbs-cell' + (side.cls ? ' ' + side.cls : '') + '">' + (side.no != null ? '<span class="sbs-no">' + side.no + '</span>' : '') + '<span class="sbs-txt">' + esc(side.text) + '</span></div>';
}
function renderSplitRows(rows, withHead = true) {
  let h = '<div class="sbs">';
  if (withHead) h += '<div class="sbs-head"><span>' + esc(t('oldVersion')) + '</span><span>' + esc(t('newVersion')) + '</span></div>';
  for (const r of rows) h += '<div class="sbs-row">' + splitCell(r.l) + splitCell(r.r) + '</div>';
  return h + '</div>';
}
function unifiedToRows(text) {
  const lines = String(text || '').split(/\r?\n/);
  const rows = [];
  let oldNo = 0, newNo = 0, del = [], add = [];
  const flush = () => {
    const n = Math.max(del.length, add.length);
    for (let k = 0; k < n; k++) rows.push({ l: k < del.length ? del[k] : null, r: k < add.length ? add[k] : null });
    del = []; add = [];
  };
  for (const line of lines) {
    const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (m) { flush(); oldNo = +m[1]; newNo = +m[2]; rows.push({ sep: line }); continue; }
    if (/^(diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename from|rename to|old mode|new mode)/.test(line)) { flush(); rows.push({ meta: line }); continue; }
    if (line.startsWith('-')) { del.push({ no: oldNo++, text: line.slice(1), cls: 'd' }); continue; }
    if (line.startsWith('+')) { add.push({ no: newNo++, text: line.slice(1), cls: 'a' }); continue; }
    flush();
    const body = line.startsWith(' ') ? line.slice(1) : line;
    rows.push({ l: { no: oldNo++, text: body }, r: { no: newNo++, text: body } });
  }
  flush();
  return rows;
}
function renderUnifiedRows(rows) {
  let h = '<div class="sbs"><div class="sbs-head"><span>' + esc(t('oldVersion')) + '</span><span>' + esc(t('newVersion')) + '</span></div>';
  for (const r of rows) {
    if (r.sep != null) { h += '<div class="sbs-sep">' + esc(r.sep) + '</div>'; continue; }
    if (r.meta != null) { h += '<div class="sbs-meta">' + esc(r.meta) + '</div>'; continue; }
    h += '<div class="sbs-row">' + splitCell(r.l) + splitCell(r.r) + '</div>';
  }
  return h + '</div>';
}
function diffToText(d) {
  const path = d.path || 'file';
  const oldT = d.oldText != null ? String(d.oldText) : '';
  const newT = d.newText != null ? String(d.newText) : '';
  const ops = lcsDiffOps(oldT === '' ? [] : oldT.split('\n'), newT === '' ? [] : newT.split('\n'));
  let out = '--- ' + path + '\n+++ ' + path + '\n';
  for (const [op, line] of ops) out += (op === '=' ? ' ' : op) + line + '\n';
  return out;
}
function renderDiff(d, mi, bi, di) {
  const path = d.path || 'file';
  let h = '<div class="diff"' + (mi != null ? ' data-diff-mi="' + mi + '" data-diff-bi="' + bi + '" data-diff-di="' + di + '"' : '') + '>';
  h += '<div class="diff-head"><span class="diff-path">' + esc(path) + '</span><span class="diff-actions">'
    + '<button type="button" class="diff-btn" data-copy-diff-path="1" title="' + esc(t('copyPath')) + '">⧉ ' + esc(t('path')) + '</button>'
    + '<button type="button" class="diff-btn" data-copy-diff="1" title="' + esc(t('copyDiff')) + '">⧉ diff</button>'
    + '<button type="button" class="diff-btn' + (diffSplit ? ' on' : '') + '" data-diff-split="1" title="' + esc(t('sideBySide')) + '">⇄</button>'
    + '</span></div>';
  if (diffSplit) {
    const oldT = d.oldText, newT = d.newText;
    let rows = [];
    if ((oldT == null || oldT === '') && (newT == null || newT === '')) rows = [];
    else if (oldT == null || oldT === '') rows = String(newT).split('\n').map((line) => ({ l: null, r: { text: line, cls: 'a' } }));
    else if (newT == null || newT === '') rows = String(oldT).split('\n').map((line) => ({ l: { text: line, cls: 'd' }, r: null }));
    else rows = opsToRows(lcsDiffOps(String(oldT).split('\n'), String(newT).split('\n')));
    h += '<div class="diff-split">' + renderSplitRows(rows) + '</div>';
  } else {
    if (d.oldText != null && d.oldText !== '') {
      h += '<pre class="diff-lines">' + d.oldText.split('\n').map((l) => '<span class="dl del">- ' + esc(l) + '</span>').join('') + '</pre>';
    }
    if (d.newText != null && d.newText !== '') {
      h += '<pre class="diff-lines">' + d.newText.split('\n').map((l) => '<span class="dl add">+ ' + esc(l) + '</span>').join('') + '</pre>';
    }
  }
  h += '</div>';
  return h;
}
function diffRef(el) {
  if (!el) return null;
  const mi = +el.dataset.diffMi, bi = +el.dataset.diffBi, di = +el.dataset.diffDi;
  const b = msgs[mi] && msgs[mi].blocks && msgs[mi].blocks[bi];
  return b && b.diffs ? b.diffs[di] : null;
}
function toggleDiffSplit() {
  diffSplit = !diffSplit;
  try { localStorage.setItem('cmdc_diff_split', diffSplit ? '1' : '0'); } catch {}
  renderGitDiff();
  scheduleRender();
}
function renderInteraction(b) {
  const tc = b.toolCall || {};
  const ri = tc.rawInput || {};
  const opts = b.options || [];
  const isQ = !!(ri.question || ri.questions);
  const hasReject = opts.some((o) => /reject/i.test(o.kind || ''));
  let html = '<div class="blk interact' + (isQ ? ' question' : '') + '">';
  html += '<div class="ilabel">' + (isQ ? t('questionFromAgent') : t('permissionRequest')) + '</div>';
  html += '<div class="ititle">' + esc(tc.title || (isQ ? (ri.question || t('question')) : (tc.kind || t('request')))) + '</div>';
  if (!isQ && Object.keys(ri).length) html += '<pre>' + esc(JSON.stringify(ri, null, 2)) + '</pre>';
  if (ri.questions && Array.isArray(ri.questions)) html += '<pre>' + esc(JSON.stringify(ri.questions, null, 2)) + '</pre>';
  if (!b.resolved) {
    html += '<div class="ibuttons">';
    for (const o of opts) {
      const isReject = /reject/i.test(o.kind || '');
      html += '<button class="ibtn ' + (isReject ? 'danger' : 'primary') + '" data-ires="' + esc(b.id) + '" data-opt="' + esc(o.optionId) + '"' + (b.sending ? ' disabled' : '') + '>' + esc(o.name || o.optionId) + '</button>';
    }
    if (!hasReject) html += '<button class="ibtn ghost" data-ires="' + esc(b.id) + '" data-opt=""' + (b.sending ? ' disabled' : '') + '>' + t('cancel') + '</button>';
    html += '</div>';
  } else {
    html += '<div class="idone">' + (b.outcome === 'cancelled' ? '✕ ' + t('cancelled') : '✓ ' + esc(b.chosen || t('selected'))) + '</div>';
  }
  html += '</div>';
  return html;
}

function messageToMarkdown(m) {
  if (!m) return '';
  if (m.role === 'user') {
    const lines = [m.text || ''];
    if (m.attachments && m.attachments.length) lines.push('', m.attachments.map((a) => '[' + (a.kind === 'image' ? 'image' : 'file') + ': ' + a.name + (a.path ? ' — ' + a.path : (a.file ? ' — ' + a.file : '')) + ']').join(' '));
    return lines.join('\n').trim();
  }
  if (m.role === 'error') return '⚠ ' + (m.text || '');
  const parts = [];
  let text = '';
  for (const b of m.blocks || []) {
    if (b.type === 'text') text += (text ? '\n\n' : '') + (b.text || '');
  }
  if (text) parts.push(text);
  const tools = (m.blocks || []).filter((b) => b.type === 'tool');
  if (!text && !tools.length) {
    const thinks = (m.blocks || []).filter((b) => b.type === 'thinking').map((b) => b.text).join('\n\n');
    if (thinks) parts.push(thinks);
  }
  if (tools.length) parts.push(tools.map((b) => '- `' + b.name + '` — ' + toolSummary(b)).join('\n'));
  return parts.join('\n\n');
}
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

function messageQuoteText(m) {
  if (!m) return '';
  if (m.role === 'user' || m.role === 'error') return String(m.text || '');
  let text = '';
  for (const b of m.blocks || []) if (b.type === 'text') text += (text ? '\n' : '') + (b.text || '');
  return text;
}
function quoteExcerpt(raw) {
  const clean = String(raw || '').replace(/\r/g, '').split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim()).join('\n');
  if (clean.length <= 280) return clean;
  const cut = clean.slice(0, 280);
  const nl = cut.lastIndexOf('\n');
  return (nl > 120 ? cut.slice(0, nl) : cut).trimEnd() + '…';
}
function quoteMessage(i) {
  const m = msgs[i];
  if (!m || !currentChatId) return;
  const excerpt = quoteExcerpt(messageQuoteText(m));
  if (!excerpt) { toast(t('nothingToQuote')); return; }
  const who = m.role === 'user' ? t('user') : t('agent');
  const quote = excerpt.split('\n').map((l, k) => (k === 0 ? '> **' + who + ':** ' : '> ') + l).join('\n') + '\n\n';
  const input = $('#input');
  input.focus();
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos), after = input.value.slice(pos);
  input.value = before + quote + after;
  const caret = (before + quote).length;
  input.setSelectionRange(caret, caret);
  autoGrow();
  try { localStorage.setItem('cmdc_draft_' + currentChatId, input.value); } catch {}
}
function messagePlainText(m) {
  if (!m) return '';
  if (m.role === 'user' || m.role === 'error') return String(m.text || '');
  const parts = [];
  for (const b of m.blocks || []) if (b.type === 'text' && (b.text || '').trim()) parts.push(b.text);
  return parts.join('\n\n').trim();
}
function userCountUpTo(i) {
  let n = 0;
  for (let k = 0; k <= i; k++) if (msgs[k] && msgs[k].role === 'user') n++;
  return n;
}
function lastAssistantIndex() {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role === 'assistant' && messagePlainText(m)) return i;
  }
  return -1;
}
function lastUserTextBefore(i) {
  for (let k = i; k >= 0; k--) {
    const m = msgs[k];
    if (m.role === 'user' && (m.text || '').trim()) return m.text;
  }
  return '';
}
function closeMsgMenu() {
  if (msgMenuEl) { msgMenuEl.remove(); msgMenuEl = null; }
}
function openMsgMenu(btn, mi) {
  closeMsgMenu();
  const m = msgs[mi];
  if (!m) return;
  const text = messagePlainText(m);
  const items = [];
  if (m.role === 'user' && (m.text || '').trim()) items.push({ act: 'edit', icon: '✎', label: t('editAndSend') });
  if (text) items.push({ act: 'copy-text', icon: 'T', label: t('copyText') });
  if (m.role === 'assistant' && text && mi === lastAssistantIndex() && !running && !streaming) items.push({ act: 'regen', icon: '↻', label: t('regenerate') });
  if (m.role === 'user' && (m.text || '').trim()) items.push({ act: 'again', icon: '↻', label: t('repeatInNewChat') });
  if (m.role === 'assistant' && lastUserTextBefore(mi)) items.push({ act: 'again', icon: '↻', label: t('repeatInNewChat') });
  if ((m.role === 'user' && (m.text || '').trim()) || (m.role === 'assistant' && text)) items.push({ act: 'fork', icon: '⑂', label: t('forkFromHere') });
  if (!items.length) return;
  const el = document.createElement('div');
  el.className = 'msg-menu';
  el.setAttribute('role', 'menu');
  el.innerHTML = items.map((it) => '<button type="button" role="menuitem" data-mact="' + it.act + '" data-mmi="' + mi + '"><span class="mm-ic">' + it.icon + '</span><span>' + esc(it.label) + '</span></button>').join('');
  document.body.appendChild(el);
  msgMenuEl = el;
  const r = btn.getBoundingClientRect();
  const mr = el.getBoundingClientRect();
  const left = Math.min(window.innerWidth - mr.width - 8, Math.max(8, r.left));
  let top = r.bottom + 4;
  if (top + mr.height > window.innerHeight - 8) top = Math.max(8, r.top - mr.height - 4);
  el.style.left = left + 'px';
  el.style.top = top + 'px';
}
document.addEventListener('click', async (e) => {
  const item = e.target.closest('[data-mact]');
  if (!item) {
    if (msgMenuEl && !e.target.closest('.msg-menu') && !e.target.closest('[data-mmsg]')) closeMsgMenu();
    return;
  }
  const act = item.dataset.mact, mi = +item.dataset.mmi;
  closeMsgMenu();
  if (act === 'copy-text') {
    const ok = await copyText(messagePlainText(msgs[mi]));
    toast(ok ? t('copied') : t('failedToCopy'));
  } else if (act === 'edit') {
    editingMsg = mi;
    scheduleRender();
    setTimeout(() => { const ta = $('#msgEditInput'); if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } }, 40);
  } else if (act === 'regen') {
    regenerate();
  } else if (act === 'again') {
    repeatInNewChat(mi);
  } else if (act === 'fork') {
    forkFromMessage(mi);
  }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && msgMenuEl) closeMsgMenu(); });
async function forkChat(userCount) {
  const j = await hapi('/chats/' + currentChatId + '/fork', { method: 'POST', body: JSON.stringify({ userCount }) });
  return j.chat;
}
async function forkFromMessage(mi) {
  if (!currentChatId) return;
  if (streaming || running) { toast(t('waitTheAgentIsReplying')); return; }
  const uc = userCountUpTo(mi);
  if (uc < 1) return;
  try {
    editingMsg = -1;
    const chat = await forkChat(uc);
    await Promise.all([loadChats(), loadProjects()]);
    await openChat(chat.id);
    toast(t('chatForked'));
  } catch (e) { toast(e.message); }
}
async function repeatInNewChat(mi) {
  if (!currentChatId) return;
  if (streaming || running) { toast(t('waitTheAgentIsReplying')); return; }
  const m = msgs[mi];
  if (!m) return;
  const text = m.role === 'user' ? (m.text || '') : lastUserTextBefore(mi);
  if (!text.trim()) return;
  try {
    editingMsg = -1;
    const body = { permissionMode: (meta && meta.permissionMode) || 'default' };
    if (meta && meta.model) body.model = meta.model;
    if (meta && meta.effort) body.effort = meta.effort;
    if (meta && meta.projectId) body.projectId = meta.projectId; else body.cwd = meta && meta.cwd;
    const { chat } = await api(hp('/chats'), { method: 'POST', body: JSON.stringify(body) });
    await Promise.all([loadChats(), loadProjects()]);
    await openChat(chat.id);
    inputEl.value = text;
    autoGrow();
    await send();
  } catch (e) { toast(e.message); }
}
async function sendEditedMessage(mi, text) {
  if (!currentChatId) return;
  if (streaming || running) { toast(t('waitTheAgentIsReplying')); return; }
  try {
    editingMsg = -1;
    const uc = Math.max(0, userCountUpTo(mi) - 1);
    const chat = await forkChat(uc);
    await Promise.all([loadChats(), loadProjects()]);
    await openChat(chat.id);
    inputEl.value = text;
    autoGrow();
    await send();
  } catch (e) { toast(e.message); scheduleRender(); }
}
async function regenerate() {
  if (!currentChatId) return;
  if (running || streaming) { toast(t('waitTheAgentIsReplying')); return; }
  let lastUser = -1;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') { lastUser = i; break; }
  if (lastUser < 0) { toast(t('nothingToRegenerate')); return; }
  const chatId = currentChatId, host = currentHost;
  const sameCtx = () => currentHost === host && currentChatId === chatId;
  msgs.length = lastUser + 1;
  running = true; streaming = true;
  updateComposer();
  render();
  let streamErr = null;
  try {
    const res = await fetch('/api/h/' + encodeURIComponent(host) + '/chats/' + chatId + '/regenerate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
      body: '{}',
    });
    if (res.status === 401) { showAuth(); streamErr = t('tokenRequired'); }
    else if (!res.ok) { let msg = 'HTTP ' + res.status; try { const j = await res.json(); if (j.error) msg = j.error; } catch {} streamErr = localizeServerError(msg); }
    else {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let rec; try { rec = JSON.parse(line); } catch { continue; }
          if (rec.kind === 'done' || rec.ephemeral) continue;
          if (!sameCtx()) continue;
          applyRecord(rec);
          scheduleRender();
        }
      }
    }
  } catch (e) { streamErr = e.message || String(e); }
  streaming = false;
  if (streamErr) toast(streamErr);
  if (sameCtx()) await openChat(chatId);
}
function renderAssistant(m, mi) {
  let html = '<div class="msg assistant"><div class="avatar">C</div><div class="assistant-body"><div class="assistant-card' + (m.done ? '' : ' streaming') + '">';
  const canReply = (m.blocks || []).some((b) => b.type === 'text' && (b.text || '').trim());
  for (let bi = 0; bi < m.blocks.length; bi++) {
    const b = m.blocks[bi];
    if (b.type === 'thinking') {
      const preview = b.text.replace(/\s+/g, ' ').slice(0, 110);
      const chars = b.text.length;
      html += '<div class="blk think"><details' + (b.open ? ' open' : '') + '><summary data-mi="' + mi + '" data-bi="' + bi + '"><span class="caret">▸</span><span class="think-label">' + t('thinking') + '</span>' + (b.open ? '' : '<span class="tprev">' + esc(preview) + (b.text.length > 110 ? '…' : '') + '</span>') + '<span class="tcount">' + (chars >= 1000 ? (chars / 1000).toFixed(1) + 'k' : chars) + ' ' + t('chars') + '</span></summary>' + (b.open ? '<div class="think-body">' + esc(b.text) + '</div>' : '') + '</details></div>';
    } else if (b.type === 'text') {
      html += '<div class="blk md">' + md(b.text) + '</div>';
    } else if (b.type === 'tool') {
      const stat = b.status === 'done' ? '✓' : (b.status === 'running' ? t('running') : t('queued'));
      let dstat = '';
      if (b.diffs && b.diffs.length) {
        const dc = b.diffs.reduce((acc, d) => { const c = diffCounts(d); acc.adds += c.adds; acc.dels += c.dels; return acc; }, { adds: 0, dels: 0 });
        dstat = '<span class="tdiff">' + (dc.adds ? '<span class="a">+' + dc.adds + '</span> ' : '') + (dc.dels ? '<span class="d">−' + dc.dels + '</span>' : '') + '</span>';
      }
      html += '<div class="blk tool ' + esc(b.status) + '"><div class="tool-head" data-mi="' + mi + '" data-bi="' + bi + '"><span class="tdot"></span><span class="tname">' + esc(b.name) + '</span><span class="tsum">' + esc(toolSummary(b)) + '</span>' + dstat + '<span class="tstat">' + stat + '</span></div>';
      if (b.open) {
        html += '<div class="tool-body">';
        if (b.diffs && b.diffs.length) for (let di = 0; di < b.diffs.length; di++) html += renderDiff(b.diffs[di], mi, bi, di);
        const toolBlock = (label, text) => {
          const s = String(text ?? '');
          if (s.length <= TOOL_TEXT_LIMIT || b.full) return '<div class="lbl">' + label + '</div><pre>' + esc(s) + '</pre>';
          return '<div class="lbl">' + label + ' · ' + fmtInt(s.length) + ' ' + t('chars') + '</div><pre>' + esc(s.slice(0, TOOL_TEXT_LIMIT)) + '…</pre><button type="button" class="more-btn" data-tool-full="' + mi + ':' + bi + '">' + t('showMore') + '</button>';
        };
        if (b.input && Object.keys(b.input).length) html += toolBlock('input', JSON.stringify(b.input, null, 2));
        if (b.result) html += toolBlock('result', b.result);
        html += '</div>';
      }
      html += '</div>';
    } else if (b.type === 'interaction') {
      html += '<div class="blk">' + renderInteraction(b) + '</div>';
    }
  }
  if (!m.done && m.blocks.length === 0) html += '<div class="blk think">…</div>';
  if (m.stats) html += '<div class="stats">' + esc(m.stats) + '</div>';
  if (m.tasteNotes && m.tasteNotes.length) {
    for (const tn of m.tasteNotes) {
      html += '<button class="taste-note" data-taste-open="1" title="' + t('openTaste') + '">🧠 Taste: ' + esc(tn.path) + (tn.snip ? ' — ' + esc(tn.snip) : '') + '</button>';
    }
  }
  html += '</div><div class="msg-foot">' + (canReply ? '<button class="msg-copy" data-reply="' + mi + '" title="' + t('reply') + '">↩ ' + t('reply') + '</button>' : '') + '<button class="msg-copy" data-copy="' + mi + '" title="' + t('copyAsMarkdown') + '">⧉ ' + t('copy') + '</button><button class="msg-copy msg-more" data-mmsg="' + mi + '" title="' + t('moreActions') + '" aria-haspopup="menu">⋯</button></div></div></div>';
  return html;
}

function fmtCost(n, currency) {
  const a = Number(n || 0);
  const cur = !currency || currency === 'USD' ? '$' : (currency === 'EUR' ? '€' : currency + ' ');
  if (!isFinite(a) || a <= 0) return cur + '0';
  if (a < 0.0001) return '<' + cur + '0.0001';
  if (a < 0.01) return cur + a.toFixed(4);
  return cur + a.toFixed(2);
}
function fmtInt(n) { return Number(n || 0).toLocaleString(LANG === 'en' ? 'en-US' : 'ru-RU'); }
function renderMeter() {
  const el = $('#ctxInfo');
  if (!ctxUsage || ctxUsage.used == null) { el.innerHTML = ''; el.title = ''; return; }
  const used = ctxUsage.used, size = ctxUsage.size || 0;
  const pct = size ? Math.min(100, Math.max(2, Math.round(used / size * 100))) : 0;
  const cost = ctxUsage.cost && ctxUsage.cost.amount != null ? ' · ' + fmtCost(ctxUsage.cost.amount, ctxUsage.cost.currency) : '';
  el.innerHTML = '<span class="ctxbar"><i style="width:' + pct + '%"></i></span>' + fmtTok(used) + (size ? ' / ' + fmtTok(size) : '') + cost;
  el.title = t('contextClickForDetails', {
    used: fmtInt(used),
    size: size ? t('of', { size: fmtInt(size), pct: Math.round(used / size * 100) }) : '',
    cost: ctxUsage.cost && ctxUsage.cost.amount != null ? ' · ' + fmtCost(ctxUsage.cost.amount, ctxUsage.cost.currency) : '',
  });
}
const ctxInfoEl = $('#ctxInfo');
ctxInfoEl.addEventListener('click', () => { if (ctxUsage && currentChatId) openCtxModal(); });
async function openCtxModal() {
  $('#ctxModal').classList.add('show');
  const body = $('#ctxBody');
  body.innerHTML = '<div class="mempty">' + t('calculating') + '</div>';
  try {
    const d = await hapi('/chats/' + currentChatId + '/usage');
    const used = d.used != null ? d.used : 0, size = d.size || 0;
    const pct = size ? Math.min(100, used / size * 100) : 0;
    const rows = [
      [t('context'), d.used != null ? fmtInt(used) + (size ? ' / ' + fmtInt(size) + ' (' + pct.toFixed(1) + '%)' : '') : t('noData')],
      [t('freeContext'), size ? fmtInt(Math.max(0, size - used)) : '—'],
      [t('sessionCost'), fmtCost(d.cost, d.costCurrency)],
      [t('requests'), fmtInt(d.turns)],
      [t('tokensInputOutput'), fmtTok(d.inputTokens) + ' / ' + fmtTok(d.outputTokens)],
      [t('fromCache'), fmtTok(d.cacheReadTokens)],
      [t('agentRuntime'), Math.round((d.durationMs || 0) / 1000) + ' ' + t('s')],
      [t('model'), d.model || 'default'],
      ['Effort', d.effort || 'default'],
      [t('mode'), d.permissionMode || 'default'],
    ];
    body.innerHTML = '<div class="ctx-bigbar"><i style="width:' + (pct ? Math.max(2, pct) : 0) + '%"></i></div>' +
      '<div class="ctx-rows">' + rows.map(([k, v]) => '<div class="ctx-row"><span class="ck">' + esc(k) + '</span><span class="cv">' + esc(v) + '</span></div>').join('') + '</div>' +
      '<div class="ctx-note">' + t('contextComesFromTheLatestACPUsage') + '</div>';
  } catch (e) { body.innerHTML = '<div class="mempty">' + esc(e.message) + '</div>'; }
}
$('#ctxClose').onclick = () => $('#ctxModal').classList.remove('show');
$('#ctxModal').addEventListener('click', (e) => { if (e.target.id === 'ctxModal') $('#ctxModal').classList.remove('show'); });

function planStatus(e, idx) { return planEdits[idx] || e.status || 'pending'; }
function pushPlanSnapshot(entries, ts) {
  if (!entries || !entries.length) return;
  const last = planHistory[0];
  if (last && JSON.stringify(last.entries) === JSON.stringify(entries)) return;
  planHistory.unshift({ ts: ts || Date.now(), entries: entries.map((e) => ({ ...e })) });
  if (planHistory.length > 50) planHistory.length = 50;
}
function renderPlan() {
  const el = $('#planBar');
  if (!planEntries || !planEntries.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  const statuses = planEntries.map((e, i) => planStatus(e, i));
  const done = statuses.filter((s) => s === 'completed').length;
  el.classList.remove('hidden');
  let html = '<div class="plan-head"><span class="plan-toggle" data-plan-act="toggle">' + t('plan') + ' · ' + done + '/' + planEntries.length + '</span>' +
    '<span class="plan-actions"><button data-plan-act="history" title="' + t('planHistory') + '">🕘 ' + planHistory.length + '</button><button data-plan-act="toggle" title="' + t('collapse') + '">' + (planCollapsed ? '▸' : '▾') + '</button></span></div>';
  if (!planCollapsed) {
    html += '<div class="plan-list">';
    planEntries.forEach((e, i) => {
      const st = statuses[i];
      const icon = st === 'completed' ? '✓' : (st === 'in_progress' ? '◐' : '○');
      html += '<div class="plan-item ' + esc(st) + '" data-plan-act="item" data-pi="' + i + '" title="' + t('clickToChangeStatus') + '"><span class="st">' + icon + '</span><span>' + esc(e.content || e.title || '') + '</span></div>';
    });
    html += '</div>';
  }
  el.innerHTML = html;
}
function openPlanHistoryModal() {
  const el = $('#planHistList');
  if (!planHistory.length) { el.innerHTML = '<div class="mempty">' + t('noPlansYet') + '</div>'; }
  else {
    el.innerHTML = planHistory.map((snap) => {
      const d = new Date(snap.ts).toLocaleString(LANG === 'en' ? 'en-US' : 'ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      const items = snap.entries.map((e) => {
        const st = e.status || 'pending';
        const icon = st === 'completed' ? '✓' : (st === 'in_progress' ? '◐' : '○');
        return '<div class="plan-item ' + esc(st) + '" style="cursor:default"><span class="st">' + icon + '</span><span>' + esc(e.content || e.title || '') + '</span></div>';
      }).join('');
      return '<div class="ph-snap"><div class="ph-time">' + esc(d) + ' · ' + snap.entries.length + ' ' + t('items') + '</div><div class="plan-list">' + items + '</div></div>';
    }).join('');
  }
  $('#planHistModal').classList.add('show');
}
$('#planBar').addEventListener('click', (e) => {
  const act = e.target.closest('[data-plan-act]');
  if (!act || !planEntries) return;
  const kind = act.dataset.planAct;
  if (kind === 'toggle') { planCollapsed = !planCollapsed; renderPlan(); }
  else if (kind === 'history') openPlanHistoryModal();
  else if (kind === 'item') {
    const i = +act.dataset.pi;
    if (planEntries[i] == null) return;
    const cur = planStatus(planEntries[i], i);
    planEdits[i] = cur === 'completed' ? 'pending' : (cur === 'pending' ? 'in_progress' : 'completed');
    try { localStorage.setItem('cmdc_plan_edit_' + currentChatId, JSON.stringify(planEdits)); } catch {}
    renderPlan();
  }
});
$('#planHistClose').onclick = () => $('#planHistModal').classList.remove('show');
$('#planHistModal').addEventListener('click', (e) => { if (e.target.id === 'planHistModal') $('#planHistModal').classList.remove('show'); });

function messageHtml(m, i) {
  if (m.role === 'user') {
    if (editingMsg === i) {
      return '<div class="msg user editing"><div class="bubble msg-edit-bubble"><textarea id="msgEditInput" class="msg-edit-input" rows="3">' + esc(m.text || '') + '</textarea><div class="msg-edit-actions"><button class="ibtn primary" data-edit-send="' + i + '">' + t('send') + '</button><button class="ibtn ghost" data-edit-cancel="1">' + t('cancel') + '</button></div></div></div>';
    }
    return '<div class="msg user"><div class="bubble">' + (m.text ? esc(m.text) : '') + attachmentsHtml(m) + '</div><div class="msg-foot">' + (m.text ? '<button class="msg-copy" data-reply="' + i + '" title="' + t('reply') + '">↩ ' + t('reply') + '</button>' : '') + '<button class="msg-copy" data-copy="' + i + '" title="' + t('copyAsMarkdown') + '">⧉ ' + t('copy') + '</button><button class="msg-copy msg-more" data-mmsg="' + i + '" title="' + t('moreActions') + '" aria-haspopup="menu">⋯</button></div></div>';
  }
  if (m.role === 'error') {
    return '<div class="msg error"><div class="bubble">⚠ ' + esc(m.text) + '</div><div class="msg-foot"><button class="msg-copy" data-copy="' + i + '" title="' + t('copyAsMarkdown') + '">⧉ ' + t('copy') + '</button></div></div>';
  }
  return renderAssistant(m, i);
}

function render() {
  renderScheduled = false;
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  if (!currentChatId) {
    if (messagesMode !== 'nochat') {
      box.innerHTML = '<div class="empty"><div class="big">🦉</div><h2>cmdc.web</h2><p>' + t('createAChatPickAProjectFolderAnd') + '</p></div>';
      messagesMode = 'nochat'; streamEl = null; msgNodes = [];
    }
  } else if (!msgs.length) {
    const key = 'empty|' + currentChatId + '|' + (meta ? meta.name : '') + '|' + (running ? 1 : 0);
    if (messagesMode !== key) {
      box.innerHTML = '<div class="empty"><div class="big">✦</div><h2>' + esc(meta ? meta.name : '') + '</h2><p>' + (running ? t('agentIsRunning') : t('describeYourFirstTaskBelowYouCan')) + '</p></div>';
      messagesMode = key; streamEl = null; msgNodes = [];
    }
  } else {
    if (!streamEl || !streamEl.isConnected || streamEl.dataset.chat !== currentChatId || streamEl.dataset.host !== currentHost) {
      box.innerHTML = '';
      streamEl = document.createElement('div');
      streamEl.className = 'stream';
      streamEl.dataset.chat = currentChatId;
      streamEl.dataset.host = currentHost;
      box.appendChild(streamEl);
      msgNodes = [];
      earlierEl = null;
      renderedStart = -1;
      renderStart = Math.max(0, msgs.length - RENDER_INITIAL);
      messagesMode = 'stream';
    }
    if (renderStart > msgs.length) renderStart = Math.max(0, msgs.length - RENDER_INITIAL);
    if (renderStart < 0) renderStart = 0;
    if (renderedStart !== renderStart) {
      streamEl.textContent = '';
      earlierEl = null;
      msgNodes = [];
      renderedStart = renderStart;
      if (renderStart > 0) {
        earlierEl = document.createElement('button');
        earlierEl.type = 'button';
        earlierEl.className = 'load-earlier';
        earlierEl.dataset.loadEarlier = '1';
        streamEl.appendChild(earlierEl);
      }
    }
    if (earlierEl) earlierEl.textContent = t('loadEarlier', { n: renderStart });
    for (const k of Object.keys(msgNodes)) {
      if (+k >= msgs.length) { const r = msgNodes[k]; if (r && r.el) r.el.remove(); delete msgNodes[k]; }
    }
    for (let i = renderStart; i < msgs.length; i++) {
      const html = messageHtml(msgs[i], i);
      const rec = msgNodes[i];
      if (!rec) {
        const tpl = document.createElement('div');
        tpl.innerHTML = html;
        const node = tpl.firstElementChild;
        streamEl.appendChild(node);
        msgNodes[i] = { el: node, html };
      } else if (rec.html !== html) {
        const tpl = document.createElement('div');
        tpl.innerHTML = html;
        const fresh = tpl.firstElementChild;
        if (fresh) {
          rec.el.className = fresh.className;
          rec.el.innerHTML = fresh.innerHTML;
        }
        rec.html = html;
      }
    }
  }
  renderPlan();
  renderMeter();
  renderQueue();
  const pill = $('#statusPill');
  const txt = $('#statusText');
  pill.classList.toggle('run', running);
  pill.classList.toggle('ok', !!currentChatId && !running);
  txt.textContent = running ? t('working') : (currentChatId ? t('ready') : 'idle');
  updateTitle();
  if (nearBottom) {
    box.scrollTop = box.scrollHeight;
    bottomMsgCount = msgs.length;
    scrollAtBottom = true;
  } else {
    scrollAtBottom = false;
  }
  if (pendingScrollAnchor) {
    const a = pendingScrollAnchor;
    pendingScrollAnchor = null;
    box.scrollTop = a.prevTop + (box.scrollHeight - a.prevHeight);
    scrollAtBottom = false;
  }
  updateScrollDownBtn();
  if (!$('#chatFindBar').classList.contains('hidden')) refreshChatFind(true);
}

function updateScrollDownBtn() {
  const box = $('#messages');
  const btn = $('#scrollDownBtn');
  if (!box || !btn) return;
  const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
  const show = !!currentChatId && box.clientHeight > 0 && dist > 120;
  btn.classList.toggle('hidden', !show);
  const badge = $('#newMsgCount');
  if (!badge) return;
  const newCount = show ? Math.max(0, msgs.length - bottomMsgCount) : 0;
  const streamingDot = show && newCount === 0 && streaming;
  badge.textContent = newCount > 0 ? String(newCount) : (streamingDot ? '•' : '');
  badge.classList.toggle('hidden', newCount <= 0 && !streamingDot);
}
$('#messages').addEventListener('scroll', () => {
  const box = $('#messages');
  if (msgMenuEl) closeMsgMenu();
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  if (Date.now() < scrollToBottomUntil) {
    if (near) { bottomMsgCount = msgs.length; scrollAtBottom = true; }
    return;
  }
  scrollAtBottom = near;
  if (near) bottomMsgCount = msgs.length;
  if (box.scrollTop < 160 && renderStart > 0 && Date.now() > earlierGuardUntil && Date.now() >= scrollToBottomUntil && !streaming) loadEarlier();
  updateScrollDownBtn();
}, { passive: true });
$('#scrollDownBtn').onclick = () => {
  const box = $('#messages');
  if (!box) return;
  bottomMsgCount = msgs.length;
  scrollAtBottom = true;
  scrollToBottomUntil = Date.now() + 650;
  updateScrollDownBtn();
  box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
  setTimeout(updateScrollDownBtn, 700);
};
window.addEventListener('resize', updateScrollDownBtn);

function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(render);
}

function loadEarlier() {
  if (renderStart <= 0 || !currentChatId) return;
  const box = $('#messages');
  pendingScrollAnchor = { prevHeight: box.scrollHeight, prevTop: box.scrollTop };
  renderStart = Math.max(0, renderStart - RENDER_PAGE);
  earlierGuardUntil = Date.now() + 400;
  render();
}
function expandAllMessages() {
  if (renderStart <= 0 || !currentChatId) return;
  const box = $('#messages');
  pendingScrollAnchor = { prevHeight: box.scrollHeight, prevTop: box.scrollTop };
  renderStart = 0;
  render();
}

$('#messages').addEventListener('click', async (e) => {
  const msgMore = e.target.closest('[data-mmsg]');
  if (msgMore) { e.stopPropagation(); openMsgMenu(msgMore, +msgMore.dataset.mmsg); return; }
  if (e.target.closest('[data-edit-cancel]')) { editingMsg = -1; scheduleRender(); return; }
  const editSend = e.target.closest('[data-edit-send]');
  if (editSend) {
    const mi = +editSend.dataset.editSend;
    const ta = $('#msgEditInput');
    const text = ta ? ta.value.trim() : '';
    if (text) sendEditedMessage(mi, text);
    return;
  }
  if (e.target.closest('[data-load-earlier]')) { loadEarlier(); return; }
  const toolFull = e.target.closest('[data-tool-full]');
  if (toolFull) {
    const [fmi, fbi] = toolFull.dataset.toolFull.split(':').map(Number);
    const b = msgs[fmi] && msgs[fmi].blocks && msgs[fmi].blocks[fbi];
    if (b) { b.full = true; scheduleRender(); }
    return;
  }
  const wrapBtn = e.target.closest('[data-wrap-code]');
  if (wrapBtn) {
    codeWrap = !codeWrap;
    try { localStorage.setItem('cmdc_codewrap', codeWrap ? '1' : '0'); } catch {}
    for (const w of document.querySelectorAll('.code-wrap')) w.classList.toggle('wrap', codeWrap);
    return;
  }
  if (e.target.closest('[data-diff-split]')) { toggleDiffSplit(); return; }
  const copyPathBtn = e.target.closest('[data-copy-diff-path]');
  if (copyPathBtn) {
    const p = copyPathBtn.closest('.diff')?.querySelector('.diff-path')?.textContent || '';
    const ok = await copyText(p);
    toast(ok ? t('copied') : t('failedToCopy'));
    return;
  }
  const copyDiffBtn = e.target.closest('[data-copy-diff]');
  if (copyDiffBtn) {
    const ref = diffRef(copyDiffBtn.closest('.diff'));
    const ok = await copyText(ref ? diffToText(ref) : '');
    toast(ok ? t('copied') : t('failedToCopy'));
    return;
  }
  const codeCopy = e.target.closest('[data-copy-code]');
  if (codeCopy) {
    e.stopPropagation();
    const wrap = codeCopy.closest('.code-wrap');
    const codeEl = wrap && wrap.querySelector('pre code');
    if (!codeEl) return;
    const ok = await copyText(codeEl.textContent || '');
    toast(ok ? t('copied') : t('failedToCopy'));
    if (ok) {
      const old = codeCopy.textContent;
      codeCopy.textContent = '✓ ' + t('copied');
      clearTimeout(codeCopy._copyTimer);
      codeCopy._copyTimer = setTimeout(() => { codeCopy.textContent = old; }, 1400);
    }
    return;
  }
  const tasteBtn = e.target.closest('[data-taste-open]');
  if (tasteBtn) { openTasteModal(); return; }
  const imgBtn = e.target.closest('[data-img]');
  if (imgBtn) { openLightbox(imgBtn.dataset.img, imgBtn.dataset.imgname || ''); return; }
  const rp = e.target.closest('[data-reply]');
  if (rp) { quoteMessage(+rp.dataset.reply); return; }
  const cp = e.target.closest('[data-copy]');
  if (cp) {
    const m = msgs[+cp.dataset.copy];
    const ok = await copyText(messageToMarkdown(m));
    toast(ok ? t('copiedAsMarkdown') : t('failedToCopy'));
    return;
  }
  const ib = e.target.closest('[data-ires]');
  if (ib) {
    const id = ib.dataset.ires;
    const opt = ib.dataset.opt || '';
    for (const m of msgs) if (m.blocks) for (const b of m.blocks) if (b.type === 'interaction' && b.id === id) b.sending = true;
    scheduleRender();
    if (!currentChatId) return;
    try {
      await api(hp('/chats/' + currentChatId + '/interaction'), { method: 'POST', body: JSON.stringify({ id, optionId: opt || null }) });
    } catch (err) {
      toast(err.message);
      for (const m of msgs) if (m.blocks) for (const b of m.blocks) if (b.type === 'interaction' && b.id === id) b.sending = false;
      scheduleRender();
    }
    return;
  }
  const el = e.target.closest('[data-mi]');
  if (!el) return;
  const mi = +el.dataset.mi, bi = +el.dataset.bi;
  const m = msgs[mi];
  if (m && m.blocks && m.blocks[bi]) {
    m.blocks[bi].open = !m.blocks[bi].open;
    scheduleRender();
  }
});

// ---------- in-chat search ----------
function clearFindHighlights() {
  const box = $('#messages');
  if (!box) return;
  const marks = [...box.querySelectorAll('mark.find-hit')];
  if (!marks.length) { findHits = []; findIndex = -1; return; }
  const parents = new Set();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
    parents.add(parent);
  }
  for (const parent of parents) parent.normalize();
  findHits = [];
  findIndex = -1;
}
function updateFindCounter() {
  const countEl = $('#chatFindCount');
  const prev = $('#chatFindPrev');
  const next = $('#chatFindNext');
  if (!countEl) return;
  if (!findQuery.trim()) { countEl.textContent = ''; if (prev) prev.disabled = true; if (next) next.disabled = true; return; }
  if (!findHits.length) { countEl.textContent = t('findNoResults'); if (prev) prev.disabled = true; if (next) next.disabled = true; return; }
  countEl.textContent = t('findCounter', { current: findIndex + 1, total: findHits.length });
  if (prev) prev.disabled = findHits.length < 2;
  if (next) next.disabled = findHits.length < 2;
}
function markCurrentChatHit(scroll) {
  for (const m of findHits) m.classList.remove('current');
  const hit = findHits[findIndex];
  if (!hit) return;
  hit.classList.add('current');
  if (scroll) hit.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
function refreshChatFind(keepIndex) {
  const prevIndex = findIndex;
  clearFindHighlights();
  const query = findQuery.trim();
  if (!query) { updateFindCounter(); return; }
  const box = $('#messages');
  const lowerQuery = query.toLocaleLowerCase();
  const acceptNode = (node) => {
    const p = node.parentElement;
    if (!p) return NodeFilter.FILTER_REJECT;
    if (p.closest('button, .msg-foot, mark.find-hit')) return NodeFilter.FILTER_REJECT;
    const det = p.closest('details');
    if (det && !det.open) return NodeFilter.FILTER_REJECT;
    return (node.nodeValue || '').trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
  };
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, { acceptNode });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue || '';
    const lowerText = text.toLocaleLowerCase();
    let idx = lowerText.indexOf(lowerQuery);
    if (idx < 0) continue;
    const frag = document.createDocumentFragment();
    let last = 0;
    while (idx >= 0) {
      if (idx > last) frag.appendChild(document.createTextNode(text.slice(last, idx)));
      const mark = document.createElement('mark');
      mark.className = 'find-hit';
      mark.textContent = text.slice(idx, idx + query.length);
      frag.appendChild(mark);
      findHits.push(mark);
      last = idx + query.length;
      idx = lowerText.indexOf(lowerQuery, last);
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
  if (findHits.length) {
    findIndex = keepIndex && prevIndex >= 0 ? Math.min(prevIndex, findHits.length - 1) : 0;
    markCurrentChatHit(!keepIndex);
  }
  updateFindCounter();
}
function stepChatFind(delta) {
  if (!findHits.length) return;
  findIndex = (findIndex + delta + findHits.length) % findHits.length;
  markCurrentChatHit(true);
  updateFindCounter();
}
function openChatFind(initialQuery) {
  if (!currentChatId) return;
  const bar = $('#chatFindBar');
  const input = $('#chatFindInput');
  bar.classList.remove('hidden');
  if (initialQuery != null) {
    input.value = String(initialQuery);
  } else {
    const sel = window.getSelection ? String(window.getSelection()).trim() : '';
    if (sel && sel.length <= 200 && !input.value.trim()) input.value = sel;
  }
  findQuery = input.value || '';
  input.focus();
  input.select();
  expandAllMessages();
  refreshChatFind(false);
}
function closeChatFind() {
  const bar = $('#chatFindBar');
  if (!bar || bar.classList.contains('hidden')) return;
  bar.classList.add('hidden');
  const input = $('#chatFindInput');
  if (input) input.value = '';
  findQuery = '';
  clearFindHighlights();
  updateFindCounter();
}
$('#chatSearchBtn').onclick = openChatFind;
$('#chatFindClose').onclick = closeChatFind;
$('#chatFindPrev').onclick = () => stepChatFind(-1);
$('#chatFindNext').onclick = () => stepChatFind(1);
$('#chatFindInput').addEventListener('input', (e) => {
  findQuery = e.target.value;
  refreshChatFind(false);
});
$('#chatFindInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); stepChatFind(e.shiftKey ? -1 : 1); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeChatFind(); }
});

// ---------- sidebar ----------
async function loadChats() {
  const { chats: list } = await api(hp('/chats'));
  chats = list;
  sidebarSig = list.map((c) => c.id + ':' + (c.running ? 1 : 0) + ':' + (c.lastAt || 0) + ':' + (c.lastPreview || '') + ':' + (c.name || '')).join('|');
  renderSidebar();
  syncCurrentMetaFromList();
}
function syncCurrentMetaFromList() {
  if (!currentChatId || !meta) return;
  const cur = chats.find((x) => x.id === currentChatId);
  if (cur && cur.name && cur.name !== meta.name && meta.nameAuto) { meta.name = cur.name; updateHeader(); }
}
async function loadProjects() {
  const j = await hapi('/projects');
  projects = j.projects || [];
  renderSidebar();
}
function saveCollapsed() { try { localStorage.setItem('cmdc_collapsed_projects', JSON.stringify([...collapsedProjects])); } catch {} }
const PINNED_CHATS_KEY = 'cmdc_pinned_chats';
function pinnedChatKeys() {
  try { const a = JSON.parse(localStorage.getItem(PINNED_CHATS_KEY) || '[]'); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []; } catch { return []; }
}
function isChatPinned(id) { return !!id && pinnedChatKeys().includes(currentHost + ':' + id); }
function togglePinnedChat(id) {
  if (!id) return;
  const key = currentHost + ':' + id;
  const arr = pinnedChatKeys();
  const i = arr.indexOf(key);
  if (i >= 0) arr.splice(i, 1); else arr.unshift(key);
  try { localStorage.setItem(PINNED_CHATS_KEY, JSON.stringify(arr.slice(0, 200))); } catch {}
  renderSidebar();
}

function chatItemHtml(c, inProject) {
  const active = c.id === currentChatId ? ' active' : '';
  let sub = c.lastPreview || '';
  if (sub === 'Импортирована сессия cmdc' || sub === 'Imported a cmdc session') sub = t('importedACmdcSession');
  sub = sub || (inProject ? '' : c.cwd);
  const seen = seenMap()[currentHost + ':' + c.id] || 0;
  const unread = !c.running && c.id !== currentChatId && (c.lastAt || 0) > seen;
  const pinned = isChatPinned(c.id);
  return '<div class="chat-item' + active + (unread ? ' unread' : '') + (pinned ? ' pinned' : '') + '" data-id="' + esc(c.id) + '" style="' + (inProject ? '' : 'margin-left:8px') + '">' +
    '<div class="ci-top">' + (c.running ? '<span class="run-dot"></span>' : (unread ? '<span class="unread-dot"></span>' : '')) +
    '<span class="ci-name">' + esc(c.name) + '</span>' +
    '<span class="ci-time">' + esc(timeAgo(c.lastAt || c.updatedAt || c.createdAt)) + '</span></div>' +
    (sub ? '<div class="ci-sub" title="' + esc(c.cwd) + '">' + esc(sub) + '</div>' : '') +
    '<button class="ci-pin' + (pinned ? ' on' : '') + '" data-pin="' + esc(c.id) + '" title="' + esc(pinned ? t('unpinChat') : t('pinChat')) + '">' + (pinned ? '📌' : '⚑') + '</button>' +
    '<button class="ci-del" data-del="' + esc(c.id) + '" title="' + t('delete') + '">✕</button></div>';
}

function renderSidebar() {
  const el = $('#chatList');
  const byProj = {};
  for (const c of chats) { const k = c.projectId || ''; (byProj[k] = byProj[k] || []).push(c); }
  let html = '';
  const pinnedSet = new Set(pinnedChatKeys());
  const pinRank = (c) => (pinnedSet.has(currentHost + ':' + c.id) ? 1 : 0);
  const sortPinned = (arr) => arr.slice().sort((a, b) => pinRank(b) - pinRank(a));
  for (const p of projects) {
    const list = sortPinned(byProj[p.id] || []);
    const collapsed = collapsedProjects.has(p.id);
    html += '<div class="proj"><div class="proj-head" data-proj="' + esc(p.id) + '">' +
      '<span class="pcaret">' + (collapsed ? '▸' : '▾') + '</span>' +
      '<span class="pname" title="' + esc(p.path) + '">' + esc(p.name) + '</span>' +
      '<span class="pcount">' + list.length + '</span>' +
      '<button class="pbtn padd" data-newchat="' + esc(p.id) + '" title="' + t('newChatInProject') + '">＋</button>' +
      '<button class="pbtn pimp" data-importsessions="' + esc(p.id) + '" title="' + t('cmdcSessionsIncludingTerminal') + '">⤵</button>' +
      '<button class="pbtn pdel" data-delproj="' + esc(p.id) + '" title="' + t('deleteProject') + '">✕</button></div>';
    if (!collapsed) {
      html += '<div class="proj-chats">' + (list.length ? list.map((c) => chatItemHtml(c, true)).join('') : '<div class="proj-empty">' + t('noChatsYet') + '</div>') + '</div>';
    }
    html += '</div>';
  }
  const unassigned = sortPinned(byProj[''] || []);
  if (unassigned.length) html += '<div class="side-label">' + t('noProject') + '</div>' + unassigned.map((c) => chatItemHtml(c, false)).join('');
  if (!projects.length && !chats.length) html = '<div class="side-empty">' + t('noProjectsYetClickToAddAProject') + '</div>';
  el.innerHTML = html;
}

$('#chatList').addEventListener('click', async (e) => {
  const pinChat = e.target.closest('[data-pin]');
  if (pinChat) {
    e.stopPropagation();
    togglePinnedChat(pinChat.dataset.pin || '');
    return;
  }
  const delChat = e.target.closest('[data-del]');
  if (delChat) {
    e.stopPropagation();
    const id = delChat.dataset.del;
    if (!confirm(t('deleteChatItWillBeMovedToTrashOn'))) return;
    try {
      await api(hp('/chats/' + id), { method: 'DELETE' });
      if (id === currentChatId) { currentChatId = null; meta = null; msgs = []; stopPoll(); saveCurrentChatPref(''); updateHeader(); updateComposer(); render(); }
      await loadChats(); await loadProjects();
    } catch (err) { toast(err.message); }
    return;
  }
  const newChatBtn = e.target.closest('[data-newchat]');
  if (newChatBtn) {
    e.stopPropagation();
    openNewChatModal(newChatBtn.dataset.newchat);
    return;
  }
  const delProj = e.target.closest('[data-delproj]');
  if (delProj) {
    e.stopPropagation();
    const pid = delProj.dataset.delproj;
    const p = projects.find((x) => x.id === pid);
    if (!confirm(t('deleteProjectItsChatsWillStayUnder', { name: p ? p.name : '' }))) return;
    try {
      await hapi('/projects/' + pid, { method: 'DELETE' });
      if (currentChatId && meta && meta.projectId === pid) {
        try { const j = await hapi('/chats/' + currentChatId + '?since=' + total); if (j.meta) { meta = j.meta; updateHeader(); } } catch {}
      }
      await loadProjects(); await loadChats();
    } catch (err) { toast(err.message); }
    return;
  }
  const impSess = e.target.closest('[data-importsessions]');
  if (impSess) {
    e.stopPropagation();
    openSessionsModal(impSess.dataset.importsessions);
    return;
  }
  const proj = e.target.closest('[data-proj]');
  if (proj) {
    const pid = proj.dataset.proj;
    if (collapsedProjects.has(pid)) collapsedProjects.delete(pid); else collapsedProjects.add(pid);
    saveCollapsed(); renderSidebar();
    return;
  }
  const item = e.target.closest('.chat-item');
  if (item) { openChat(item.dataset.id); closeSidebar(); }
});

function closeSidebar() { $('#sidebar').classList.remove('open'); $('#backdrop').classList.remove('show'); }
function closeDrawers() {
  $('#gitDrawer').classList.remove('open');
  $('#filesDrawer').classList.remove('open');
  $('#drawerBackdrop').classList.remove('show');
  gitSelected = ''; filesRel = '';
  $('#gitFiles').innerHTML = ''; $('#gitDiff').innerHTML = ''; $('#gitBranch').textContent = '';
  $('#filesList').innerHTML = ''; $('#filesPreview').innerHTML = ''; $('#filesPath').textContent = '';
}
$('#menuBtn').onclick = () => { $('#sidebar').classList.toggle('open'); $('#backdrop').classList.toggle('show'); };
$('#backdrop').onclick = closeSidebar;

// ---------- chat ----------
function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

function saveCurrentChatPref(id) {
  try {
    localStorage.setItem('cmdc_host', currentHost);
    if (id) localStorage.setItem('cmdc_current_chat', id); else localStorage.removeItem('cmdc_current_chat');
    const h = '#host=' + encodeURIComponent(currentHost) + (id ? '&chat=' + encodeURIComponent(id) : '');
    history.replaceState(null, '', h);
  } catch {}
}

async function fetchChat(since, host = currentHost, chatId = currentChatId) {
  return api('/api/h/' + encodeURIComponent(host) + '/chats/' + chatId + '?since=' + since);
}

async function openChat(id) {
  if (!id) return;
  stopPoll();
  closeChatFind();
  bottomMsgCount = 0; scrollAtBottom = true; $('#scrollDownBtn').classList.add('hidden');
  currentChatId = id;
  meta = null; msgs = []; running = false; streaming = false; total = 0;
  editingMsg = -1; closeMsgMenu();
  sessionCommands = []; ctxUsage = null; planEntries = null; planHistory = []; planEdits = {}; pendingAttachments = [];
  try { planEdits = JSON.parse(localStorage.getItem('cmdc_plan_edit_' + id) || '{}'); } catch {}
  closePopup();
  closeDrawers();
  saveCurrentChatPref(id);
  renderSidebar();
  streamEl = null; msgNodes = []; messagesMode = '';
  $('#messages').innerHTML = '<div class="loading">' + t('loading') + '</div>';
  renderPlan(); renderMeter();
  try {
    const j = await api(hp('/chats/' + id + '?since=0'));
    if (currentChatId !== id) return;
    meta = j.meta; running = j.running;
    for (const rec of j.records) applyRecord(rec);
    total = j.total;
    const draft = localStorage.getItem('cmdc_draft_' + id) || '';
    inputEl.value = draft;
    autoGrow();
  } catch (e) { msgs.push({ role: 'error', text: e.message }); }
  bottomMsgCount = msgs.length; scrollAtBottom = true;
  updateHeader(); updateComposer(); renderAttachments(); render();
  markSeen(id);
  renderSidebar();
  loadChatOptions(id).catch(() => {});
  if (running) startPoll();
}

async function duplicateChat() {
  if (!currentChatId || !meta) return;
  if (streaming) { toast(t('waitTheAgentIsReplying')); return; }
  try {
    const body = { permissionMode: meta.permissionMode || 'default' };
    if (meta.model) body.model = meta.model;
    if (meta.effort) body.effort = meta.effort;
    if (meta.projectId) body.projectId = meta.projectId; else body.cwd = meta.cwd;
    const { chat } = await api(hp('/chats'), { method: 'POST', body: JSON.stringify(body) });
    await Promise.all([loadChats(), loadProjects()]);
    await openChat(chat.id);
    toast(t('chatCreated'));
  } catch (e) { toast(e.message); }
}
$('#duplicateChatBtn').onclick = duplicateChat;

async function loadChatOptions(id) {
  try {
    const j = await api(hp('/chats/' + id + '/options'));
    if (id !== currentChatId) return;
    const cfg = Array.isArray(j.configOptions) ? j.configOptions : [];
    if (cfg.length) {
      const eff = cfg.find((c) => c.id === 'effort');
      effortChoices = eff && Array.isArray(eff.options) ? eff.options.map((o) => o.value).filter((v) => v && v !== 'default') : [];
    }
    if (meta && Object.prototype.hasOwnProperty.call(j, 'effort') && (meta.effort || null) !== (j.effort || null)) {
      meta.effort = j.effort || undefined;
      updateHeader();
      const c = chats.find((x) => x.id === meta.id); if (c) c.effort = meta.effort;
    }
    if (Array.isArray(j.commands) && j.commands.length) sessionCommands = j.commands;
    if (j.usage) ctxUsage = j.usage;
    if (j.plan && !planEntries) { planEntries = j.plan; pushPlanSnapshot(planEntries, Date.now()); }
    renderMeter(); renderPlan();
  } catch {}
}

function startPoll() {
  stopPoll();
  pollTimer = setInterval(async () => {
    if (!currentChatId || streaming) return;
    try {
      const id = currentChatId;
      const j = await fetchChat(total);
      if (id !== currentChatId) return;
      for (const rec of j.records) applyRecord(rec);
      total = j.total;
      const was = running;
      running = j.running;
      if (was !== running) { updateComposer(); loadChats().catch(() => {}); }
      if (j.records.length || was !== running) scheduleRender();
      if (!running) stopPoll();
    } catch {}
  }, 1000);
}

function updateHeader() {
  const noChat = !meta;
  $('#modelChip').style.display = noChat ? 'none' : '';
  $('#effortChip').style.display = noChat ? 'none' : '';
  $('#permChip').style.display = noChat ? 'none' : '';
  $('#gitBtn').style.display = noChat ? 'none' : '';
  $('#filesBtn').style.display = noChat ? 'none' : '';
  $('#exportBtn').style.display = noChat ? 'none' : '';
  $('#compareBtn').style.display = noChat ? 'none' : '';
  $('#schedBtn').style.display = noChat ? 'none' : '';
  $('#chatSearchBtn').style.display = noChat ? 'none' : '';
  $('#duplicateChatBtn').style.display = noChat ? 'none' : '';
  $('#renameBtn').style.display = noChat ? 'none' : '';
  if (!meta) {
    $('#chatName').textContent = 'cmdc web';
    $('#chatMeta').textContent = t('pickAChatOrCreateANewOne');
    $('#sideFoot').textContent = '';
    return;
  }
  $('#chatName').textContent = meta.name;
  const proj = meta.projectId ? projects.find((p) => p.id === meta.projectId) : null;
  $('#chatMeta').textContent = (proj ? proj.name + ' · ' : '') + meta.cwd + (meta.sessionTitle && meta.sessionTitle !== meta.name ? ' · ' + meta.sessionTitle : '');
  $('#modelChip').textContent = 'model: ' + modelDisplayName(meta.model);
  $('#modelChip').title = t('model2') + (meta.model || 'default');
  $('#modelChip').classList.toggle('accent', !meta.model);
  $('#effortChip').textContent = 'effort: ' + (meta.effort || 'default');
  $('#permChip').textContent = 'mode: ' + (meta.permissionMode || 'default');
  $('#sideFoot').textContent = '';
}

function updateComposer() {
  const btn = $('#sendBtn');
  if (running) { btn.textContent = '■'; btn.title = t('stop'); btn.classList.add('stop'); }
  else { btn.textContent = '➤'; btn.title = t('send'); btn.classList.remove('stop'); }
  btn.disabled = !currentChatId ? !running : false;
  $('#input').disabled = !currentChatId;
  $('#attachBtn').disabled = !currentChatId;
  $('#input').placeholder = currentChatId ? t('describeATaskForTheAgent') : t('pickOrCreateAChatFirst');
}

// ---------- send ----------
async function send() {
  if (!currentChatId) return;
  const input = $('#input');
  const text = input.value.trim();
  const atts = pendingAttachments.slice();
  if (!text && !atts.length) return;
  input.value = '';
  try { localStorage.removeItem('cmdc_draft_' + currentChatId); } catch {}
  pendingAttachments = [];
  renderAttachments();
  autoGrow();
  closePopup();
  if (running || streaming) {
    currentQueue().push({ text, atts });
    saveQueues(); renderQueue();
    toast(t('queued2', { n: currentQueue().length }));
    return;
  }
  await deliver({ text, atts });
}

const queues = (() => { try { return JSON.parse(localStorage.getItem('cmdc_queues') || '{}') || {}; } catch { return {}; } })();
function saveQueues() { try { localStorage.setItem('cmdc_queues', JSON.stringify(queues)); } catch {} }
function currentQueue() { if (!currentChatId) return []; if (!Array.isArray(queues[currentChatId])) queues[currentChatId] = []; return queues[currentChatId]; }
function renderQueue() {
  const el = $('#queueRow');
  if (!el) return;
  const q = currentChatId ? currentQueue() : [];
  el.innerHTML = q.map((item, i) => '<div class="qchip"><span>⏳</span><span class="qt">' + esc((item.text || '').slice(0, 140) || t('attachment')) + '</span><button data-qdel="' + i + '" title="' + t('remove') + '">✕</button></div>').join('');
}
$('#queueRow').addEventListener('click', (e) => {
  const b = e.target.closest('[data-qdel]');
  if (!b || !currentChatId) return;
  currentQueue().splice(+b.dataset.qdel, 1); saveQueues(); renderQueue();
});
let skipAutoQueue = false;

async function deliver(item) {
  if (!currentChatId) return;
  const chatId = currentChatId;
  const host = currentHost;
  const sameCtx = () => currentHost === host && currentChatId === chatId;
  const text = item.text || '';
  const atts = item.atts || [];
  const images = atts.filter((a) => a.kind === 'image').map((a) => ({ name: a.name, mimeType: a.mimeType, data: a.data }));
  const resources = atts.filter((a) => a.kind === 'resource').map((a) => ({ name: a.name, mimeType: a.mimeType, text: a.text }));
  msgs.push({ role: 'user', text, attachments: atts.map((a) => ({ kind: a.kind, name: a.name })) });
  running = true; streaming = true;
  updateComposer();
  render();

  let streamErr = null;
  try {
    const res = await fetch('/api/h/' + encodeURIComponent(host) + '/chats/' + chatId + '/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
      body: JSON.stringify({ text, images, resources }),
    });
    if (res.status === 401) { showAuth(); streamErr = t('tokenRequired'); if (sameCtx()) { if (!inputEl.value) inputEl.value = text; pendingAttachments = atts; renderAttachments(); msgs.pop(); } }
    else if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch {}
      streamErr = localizeServerError(msg);
      if (sameCtx()) { if (!inputEl.value) inputEl.value = text; pendingAttachments = atts; renderAttachments(); msgs.pop(); }
    } else {
      total++;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let rec; try { rec = JSON.parse(line); } catch { continue; }
          if (rec.kind === 'done') continue;
          if (rec.ephemeral) {
            if (!sameCtx()) continue;
            applyRecord(rec);
            scheduleRender();
            continue;
          }
          if (!sameCtx()) continue;
          total++;
          applyRecord(rec);
          scheduleRender();
        }
      }
    }
  } catch (e) { streamErr = e.message || String(e); }

  if (streamErr && sameCtx() && !msgs.some((m) => m.role === 'error' && m.text === streamErr)) msgs.push({ role: 'error', text: streamErr });
  streaming = false;
  if (sameCtx()) {
    renderAttachments();
    try {
      const j = await fetchChat(total, host, chatId);
      if (sameCtx()) {
        for (const rec of j.records) applyRecord(rec);
        total = j.total;
        running = j.running;
      }
    } catch { if (sameCtx()) running = false; }
    updateComposer();
    render();
    markSeen(chatId);
    renderSidebar();
    if (document.hidden) notify('cmdc · ' + (meta ? meta.name : t('chat')), t('replyIsReady'));
    if (running) startPoll();
    else if (!skipAutoQueue) {
      const q = currentQueue();
      if (q.length) {
        const next = q.shift();
        saveQueues(); renderQueue();
        setTimeout(() => { if (currentHost === host && currentChatId === chatId && !running && !streaming) deliver(next); }, 60);
      }
    }
    skipAutoQueue = false;
  }
  loadChats().catch(() => {});
}

let aborting = false;
$('#sendBtn').onclick = async () => {
  if (running) {
    if (aborting) return;
    aborting = true;
    try { await api(hp('/chats/' + currentChatId + '/stop'), { method: 'POST' }); skipAutoQueue = true; toast(t('stopping')); } catch {}
    aborting = false;
    return;
  }
  send();
};

const inputEl = $('#input');
function autoGrow() {
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(220, inputEl.scrollHeight) + 'px';
}
inputEl.addEventListener('input', () => {
  autoGrow();
  if (currentChatId) {
    try { localStorage.setItem('cmdc_draft_' + currentChatId, inputEl.value); } catch {}
  }
  updatePopup();
});
inputEl.addEventListener('keydown', (e) => {
  if (popupKind && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
    if (e.key === 'Escape') { e.preventDefault(); closePopup(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); popupIndex = (popupIndex + 1) % Math.max(1, popupItems.length); renderPopup(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); popupIndex = (popupIndex - 1 + Math.max(1, popupItems.length)) % Math.max(1, popupItems.length); renderPopup(); return; }
    if ((e.key === 'Enter' || e.key === 'Tab') && popupItems.length) { e.preventDefault(); pickPopup(popupIndex); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});
inputEl.addEventListener('blur', () => setTimeout(closePopup, 150));
inputEl.addEventListener('click', () => updatePopup());

// ---------- popup: slash commands & @files ----------
function closePopup() { popupKind = null; popupItems = []; popupIndex = 0; $('#popup').classList.remove('show'); $('#popup').innerHTML = ''; }

function updatePopup() {
  if (!currentChatId) return closePopup();
  const pos = inputEl.selectionStart ?? inputEl.value.length;
  const before = inputEl.value.slice(0, pos);
  const slash = before.match(/^\/([a-zA-Z0-9_-]*)$/);
  if (slash && sessionCommands.length) {
    const q = slash[1].toLowerCase();
    const items = sessionCommands.filter((c) => (c.name || '').toLowerCase().startsWith(q)).slice(0, 14);
    if (items.length) { popupKind = 'slash'; popupItems = items; popupIndex = 0; popupStart = 0; return renderPopup(); }
  }
  const at = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (at) {
    const q = at[1];
    popupKind = 'file';
    popupStart = pos - q.length - 1;
    if (q !== lastFileQuery) {
      lastFileQuery = q;
      popupItems = [];
      renderPopup(true);
      clearTimeout(fileQueryTimer);
      fileQueryTimer = setTimeout(async () => {
        try {
          const j = await api(hp('/chats/' + currentChatId + '/files?q=' + encodeURIComponent(q)));
          if (popupKind === 'file' && lastFileQuery === q) { popupItems = j.files || []; popupIndex = 0; renderPopup(); }
        } catch { popupItems = []; renderPopup(); }
      }, 160);
    } else renderPopup();
    return;
  }
  closePopup();
}

let popupLoading = false;
function renderPopup(loading) {
  popupLoading = !!loading;
  const el = $('#popup');
  if (!popupKind) { el.classList.remove('show'); return; }
  if (popupLoading) { el.innerHTML = '<div class="pempty">' + t('searchingFiles') + '</div>'; el.classList.add('show'); return; }
  if (!popupItems.length) { el.innerHTML = '<div class="pempty">' + t('nothingFound') + '</div>'; el.classList.add('show'); return; }
  if (popupKind === 'slash') {
    let lastGroup = '';
    el.innerHTML = popupItems.map((c, i) => {
      const grp = (c.name || '').includes(':') ? t('skills') : t('commands');
      const head = grp !== lastGroup ? '<div class="pgroup">' + grp + '</div>' : '';
      lastGroup = grp;
      const hint = c.input && c.input.hint ? '<span class="phint">' + esc(c.input.hint) + '</span>' : '';
      return head + '<div class="pitem' + (i === popupIndex ? ' sel' : '') + '" data-pi="' + i + '"><span class="pn">/' + esc(c.name) + '</span><span class="pd">' + esc(c.description || '') + '</span>' + hint + '</div>';
    }).join('');
  } else {
    el.innerHTML = popupItems.map((f, i) => '<div class="pitem' + (i === popupIndex ? ' sel' : '') + '" data-pi="' + i + '"><span class="pn">@' + esc(f) + '</span></div>').join('');
  }
  el.classList.add('show');
}

$('#popup').addEventListener('mousedown', (e) => {
  const it = e.target.closest('[data-pi]');
  if (it) { e.preventDefault(); pickPopup(+it.dataset.pi); }
});

function pickPopup(i) {
  const item = popupItems[i];
  if (item == null) return;
  if (popupKind === 'slash') {
    inputEl.value = '/' + item.name + ' ';
  } else {
    const pos = inputEl.selectionStart ?? inputEl.value.length;
    const val = inputEl.value;
    inputEl.value = val.slice(0, popupStart) + '@' + item + ' ' + val.slice(pos);
  }
  closePopup();
  inputEl.focus();
  autoGrow();
  if (currentChatId) { try { localStorage.setItem('cmdc_draft_' + currentChatId, inputEl.value); } catch {} }
}

// ---------- attachments ----------
$('#attachBtn').onclick = () => $('#fileInput').click();
$('#fileInput').addEventListener('change', (e) => { addAttachmentFiles(e.target.files); e.target.value = ''; });

function addAttachmentFiles(files) {
  for (const f of Array.from(files || [])) {
    if (f.type && f.type.startsWith('image/')) {
      if (f.size > 8 * 1024 * 1024) { toast(t('imageIsLargerThan8MB')); continue; }
      const r = new FileReader();
      r.onload = () => {
        const dataUrl = String(r.result || '');
        const comma = dataUrl.indexOf(',');
        pendingAttachments.push({ kind: 'image', name: f.name || 'image.png', mimeType: f.type || 'image/png', data: dataUrl.slice(comma + 1), preview: dataUrl });
        renderAttachments();
      };
      r.readAsDataURL(f);
    } else if (f.size <= 300 * 1024) {
      const r = new FileReader();
      r.onload = () => {
        pendingAttachments.push({ kind: 'resource', name: f.name || 'file.txt', mimeType: f.type || 'text/plain', text: String(r.result || '') });
        renderAttachments();
      };
      r.readAsText(f);
    } else {
      toast(t('fileIsLargerThan300KBMentionItWith', { name: f.name }));
    }
  }
}

function renderAttachments() {
  const el = $('#attRow');
  el.innerHTML = pendingAttachments.map((a, i) =>
    '<div class="att-chip">' + (a.kind === 'image' && a.preview ? '<img src="' + a.preview + '" alt="">' : '<span>' + (a.kind === 'image' ? '🖼' : '📄') + '</span>') +
    '<span class="an">' + esc(a.name) + '</span><button data-att="' + i + '" title="' + t('remove') + '">✕</button></div>'
  ).join('');
}
$('#attRow').addEventListener('click', (e) => {
  const b = e.target.closest('[data-att]');
  if (b) { pendingAttachments.splice(+b.dataset.att, 1); renderAttachments(); }
});

inputEl.addEventListener('paste', (e) => {
  const files = e.clipboardData && e.clipboardData.files;
  if (files && files.length) {
    e.preventDefault();
    addAttachmentFiles(files);
  }
});

const composer = $('#composer');
composer.addEventListener('dragover', (e) => { e.preventDefault(); composer.classList.add('dragover'); });
composer.addEventListener('dragleave', () => composer.classList.remove('dragover'));
composer.addEventListener('drop', (e) => {
  e.preventDefault();
  composer.classList.remove('dragover');
  if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) addAttachmentFiles(e.dataTransfer.files);
});

// ---------- model picker ----------
let modelPickTarget = null; // 'chat' | 'new'
let ncModelValue = '';
const FAVORITES_KEY = 'cmdc_favorite_models';
const RECENT_KEY = 'cmdc_recent_models';
function readModelIdList(key) {
  try { const a = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(a) ? a.filter((x) => typeof x === 'string' && x) : []; } catch { return []; }
}
function favoriteModels() { return readModelIdList(FAVORITES_KEY); }
function recentModels() { return readModelIdList(RECENT_KEY); }
function toggleFavoriteModel(id) {
  if (!id) return;
  const arr = favoriteModels();
  const i = arr.findIndex((x) => x.toLowerCase() === id.toLowerCase());
  if (i >= 0) arr.splice(i, 1); else arr.unshift(id);
  try { localStorage.setItem(FAVORITES_KEY, JSON.stringify(arr.slice(0, 60))); } catch {}
}
function rememberRecentModel(id) {
  if (!id) return;
  const arr = recentModels().filter((x) => x.toLowerCase() !== id.toLowerCase());
  arr.unshift(id);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(arr.slice(0, 10))); } catch {}
}

async function getModels(force) {
  if (!modelsData || force) modelsData = await api('/api/models' + (force ? '?refresh=1' : ''));
  return modelsData;
}

function updateNcModelBtn() {
  const def = modelsData && modelsData.defaultModel;
  $('#ncModelBtn').textContent = ncModelValue ? modelDisplayName(ncModelValue) + ' · ' + ncModelValue : (t('default') + (def ? ' (' + def + ')' : ''));
}

async function openModelPicker(target) {
  modelPickTarget = target;
  $('#modelTitle').textContent = target === 'chat' ? t('chatModel') : t('newChatComparison');
  $('#modelSearch').value = '';
  modelFilters = { vision: false, free: false, reasoning: false, zdr: false, provider: '', sort: 'default' };
  $('#mfSort').value = 'default';
  document.querySelectorAll('#modelFilterBar .mfilt').forEach((b) => b.classList.remove('on'));
  $('#modelList').innerHTML = '<div class="mempty">' + t('loadingModelCatalog') + '</div>';
  $('#modelModal').classList.add('show');
  setTimeout(() => $('#modelSearch').focus(), 40);
  try {
    await getModels();
    const provCounts = {};
    for (const m of modelsData.models) { const k = providerKey(m); provCounts[k] = (provCounts[k] || 0) + 1; }
    const provSel = $('#mfProvider');
    provSel.innerHTML = '<option value="">' + t('allProviders') + '</option>' + Object.keys(provCounts).sort((a, b) => providerLabel(a).localeCompare(providerLabel(b), LANG === 'en' ? 'en' : 'ru')).map((k) => '<option value="' + esc(k) + '">' + esc(providerLabel(k)) + ' (' + provCounts[k] + ')</option>').join('');
    provSel.value = '';
    renderModelList('');
  } catch (e) { $('#modelList').innerHTML = '<div class="mempty">' + t('failedToLoadModels') + esc(e.message) + '<br><br>' + t('tryClickingRefreshOrCheckTheServer') + '</div>'; }
}
$('#mfProvider').addEventListener('change', (e) => { modelFilters.provider = e.target.value; renderModelList($('#modelSearch').value || ''); });
$('#modelFilterBar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-mf]');
  if (!b) return;
  const k = b.dataset.mf;
  modelFilters[k] = !modelFilters[k];
  b.classList.toggle('on', modelFilters[k]);
  renderModelList($('#modelSearch').value || '');
});
$('#mfSort').addEventListener('change', (e) => { modelFilters.sort = e.target.value; renderModelList($('#modelSearch').value || ''); });
$('#modelRefresh').onclick = async () => {
  $('#modelList').innerHTML = '<div class="mempty">' + t('refreshingModelCatalog') + '</div>';
  try { await getModels(true); renderModelList($('#modelSearch').value || ''); toast(t('catalogRefreshedModels', { n: modelsData.count || modelsData.models.length })); }
  catch (e) { $('#modelList').innerHTML = '<div class="mempty">' + t('failedToRefresh') + esc(e.message) + '</div>'; }
};

function modelDisplayName(id) {
  if (!id) return 'default';
  if (modelsData && Array.isArray(modelsData.models)) {
    const m = modelsData.models.find((x) => x.id === id);
    if (m && m.name) return m.name;
  }
  return shortModel(id);
}
function fmtCtx(n) {
  if (!n) return '';
  if (n >= 1000000) { const v = n / 1000000; return (Number.isInteger(v) ? v : v.toFixed(1)) + 'M'; }
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(n);
}
function fmtPrice(n) {
  const a = Number(n || 0);
  if (!isFinite(a) || a === 0) return '0';
  if (a < 0.01) return a.toFixed(3);
  return a.toFixed(2).replace(/\.?0+$/, '');
}
function modelItemHtml(m, cur, favSet) {
  const parts = [];
  if (m.contextLength) parts.push('ctx ' + fmtCtx(m.contextLength));
  if (m.maxOutputTokens) parts.push('out ≤ ' + fmtCtx(m.maxOutputTokens));
  if (m.modalities && m.modalities.includes('image')) parts.push('🖼 vision');
  if (m.modalities && m.modalities.includes('file')) parts.push('📎 files');
  const priceFree = m.pricing && m.pricing.inputCost === 0 && m.pricing.outputCost === 0;
  if (priceFree) parts.push(t('free'));
  else if (m.pricing && (m.pricing.inputCost != null || m.pricing.outputCost != null)) parts.push('$' + fmtPrice(m.pricing.inputCost) + ' / $' + fmtPrice(m.pricing.outputCost) + ' ' + t('per1M'));
  if (Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length) parts.push('effort: ' + m.reasoningEfforts.join('/'));
  if (m.minimumPlan) parts.push(t('plan2') + m.minimumPlan);
  if (m.zdr) parts.push('ZDR');
  const tip = [m.name, m.id, m.desc, m.pricing ? (t('input') + fmtPrice(m.pricing.inputCost) + t('output') + fmtPrice(m.pricing.outputCost) + t('cacheRead') + fmtPrice(m.pricing.cacheReadCost) + (m.pricing.cacheWriteCost != null ? t('cacheWrite') + fmtPrice(m.pricing.cacheWriteCost) : '') + t('per1MTokens')) : '', m.notice].filter(Boolean).join('\n');
  const isFav = !!(favSet && favSet.has(String(m.id || '').toLowerCase()));
  const favBtn = m.id ? '<button type="button" class="mfav' + (isFav ? ' on' : '') + '" data-mfav="' + esc(m.id) + '" title="' + esc(isFav ? t('removeFromFavorites') : t('addToFavorites')) + '">' + (isFav ? '★' : '☆') + '</button>' : '';
  return '<div class="mitem' + (m.id === cur ? ' sel' : '') + '" data-id="' + esc(m.id) + '" title="' + esc(tip) + '">' +
    '<div class="mid-row"><span class="mname">' + esc(m.name || shortModel(m.id)) + '</span><span class="mslug">' + esc(m.id) + '</span>' + (m.badge ? '<span class="mbadge">' + esc(m.badge) + '</span>' : '') + favBtn + '</div>' +
    '<div class="mdesc">' + esc(m.desc || '') + '</div>' +
    (parts.length ? '<div class="mmeta">' + parts.map((p) => '<span>' + esc(p) + '</span>').join('') + '</div>' : '') +
    (m.notice ? '<div class="mnotice">ℹ ' + esc(m.notice) + '</div>' : '') +
    '</div>';
}

let modelFilters = { vision: false, free: false, reasoning: false, zdr: false, provider: '', sort: 'default' };
function providerKey(m) {
  const id = String(m.id || '');
  let p = id.includes('/') ? id.split('/')[0].toLowerCase() : '';
  if (!p) {
    if (/^claude/i.test(id)) p = 'anthropic';
    else if (/^(gpt|o\d)/i.test(id)) p = 'openai';
    else if (/^gemini/i.test(id)) p = 'google';
    else if (/^grok/i.test(id)) p = 'xai';
    else p = 'other';
  }
  if (p === 'z-ai') p = 'zai-org';
  if (p === 'minimax') p = 'minimaxai';
  return p;
}
const PROVIDER_LABELS = {
  deepseek: 'DeepSeek', moonshotai: 'Moonshot AI', 'zai-org': 'Z.AI', qwen: 'Qwen', google: 'Google',
  meta: 'Meta', anthropic: 'Anthropic', openai: 'OpenAI', xai: 'xAI', minimaxai: 'MiniMax', tencent: 'Tencent',
  stepfun: 'StepFun', xiaomi: 'Xiaomi', nvidia: 'NVIDIA', amazon: 'Amazon', mistral: 'Mistral', sakana: 'Sakana',
  subquadratic: 'Subquadratic', stealth: 'Stealth', thinkingmachines: 'Thinking Machines', inclusionai: 'InclusionAI',
  ornith: 'Ornith', reflection: 'Reflection', recursive: 'Recursive', typesafe: 'Typesafe', other: t('other'),
};
function providerLabel(key) { return PROVIDER_LABELS[key] || key.charAt(0).toUpperCase() + key.slice(1); }
function modelPassesFilters(m) {
  if (modelFilters.vision && !(m.modalities && m.modalities.includes('image'))) return false;
  if (modelFilters.free && !((m.pricing && m.pricing.inputCost === 0 && m.pricing.outputCost === 0) || /:free$/i.test(m.id))) return false;
  if (modelFilters.reasoning && !(Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length)) return false;
  if (modelFilters.zdr && !m.zdr) return false;
  if (modelFilters.provider && providerKey(m) !== modelFilters.provider) return false;
  return true;
}
function modelSortValue(m) {
  if (modelFilters.sort === 'price-asc') return (Number(m.pricing?.inputCost ?? 0) + Number(m.pricing?.outputCost ?? 0));
  if (modelFilters.sort === 'ctx-desc') return -(m.contextLength || 0);
  if (modelFilters.sort === 'name-asc') return (m.name || m.id).toLowerCase();
  return null;
}
function renderModelList(q) {
  const cur = modelPickTarget === 'chat' ? (meta && meta.model) : (modelPickTarget === 'cmp1' ? cmpModel[0] : (modelPickTarget === 'cmp2' ? cmpModel[1] : ncModelValue));
  const query = q.trim().toLowerCase();
  const anyFilter = modelFilters.vision || modelFilters.free || modelFilters.reasoning || modelFilters.zdr || modelFilters.provider || modelFilters.sort !== 'default';
  const favIdList = favoriteModels();
  const favSet = new Set(favIdList.map((id) => id.toLowerCase()));
  let html = '';
  if (!query && !anyFilter && modelsData.defaultModel) {
    const def = modelsData.models.find((x) => x.id === modelsData.defaultModel);
    html += '<div class="mitem' + (cur ? '' : ' sel') + '" data-id=""><div class="mid-row"><span class="mname">' + t('default2') + esc(def ? def.name : modelsData.defaultModel) + '</span><span class="mslug">' + esc(modelsData.defaultModel) + '</span></div><div class="mdesc">' + t('modelFromTheCmdcConfig') + '</div></div>';
  }
  if (!query && !anyFilter) {
    const byId = new Map(modelsData.models.map((m) => [String(m.id).toLowerCase(), m]));
    const favModels = favIdList.map((id) => byId.get(id.toLowerCase())).filter(Boolean);
    if (favModels.length) {
      html += '<div class="mgroup pinned">' + esc(t('favoritesSection')) + '</div>' + favModels.map((m) => modelItemHtml(m, cur, favSet)).join('');
    }
    const recent = recentModels().map((id) => byId.get(id.toLowerCase())).filter(Boolean).filter((m) => !favSet.has(String(m.id).toLowerCase()));
    if (recent.length) {
      html += '<div class="mgroup pinned">' + esc(t('recentSection')) + '</div>' + recent.map((m) => modelItemHtml(m, cur, favSet)).join('');
    }
  }
  let list = modelsData.models.filter((m) => {
    if (!modelPassesFilters(m)) return false;
    if (!query) return true;
    return m.id.toLowerCase().includes(query) || (m.name || '').toLowerCase().includes(query) || (m.desc || '').toLowerCase().includes(query) || (m.group || '').toLowerCase().includes(query);
  });
  if (modelFilters.sort === 'price-asc') list = list.slice().sort((a, b) => (Number(a.pricing?.inputCost ?? 0) + Number(a.pricing?.outputCost ?? 0)) - (Number(b.pricing?.inputCost ?? 0) + Number(b.pricing?.outputCost ?? 0)));
  else if (modelFilters.sort === 'ctx-desc') list = list.slice().sort((a, b) => (b.contextLength || 0) - (a.contextLength || 0));
  else if (modelFilters.sort === 'name-asc') list = list.slice().sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id, LANG === 'en' ? 'en' : 'ru'));
  let group = '';
  let count = 0;
  for (const m of list) {
    if (m.group !== group) { group = m.group; html += '<div class="mgroup">' + esc(group) + '</div>'; }
    html += modelItemHtml(m, cur, favSet);
    count++;
  }
  if (!count) html += '<div class="mempty">' + t('nothingFoundTryResettingFilters') + '</div>';
  $('#modelList').innerHTML = html;
  const total = modelsData.models.length;
  $('#modelCount').textContent = t('showingOf', { count, total, suffix: anyFilter || query ? t('filtersActive') : '' });
}

async function pickModel(id) {
  if (id) rememberRecentModel(id);
  $('#modelModal').classList.remove('show');
  if (modelPickTarget === 'new') { ncModelValue = id; updateNcModelBtn(); return; }
  if (modelPickTarget === 'cmp1') { cmpModel[0] = id; updateCmpButtons(); return; }
  if (modelPickTarget === 'cmp2') { cmpModel[1] = id; updateCmpButtons(); return; }
  await patchChat({ model: id });
}

$('#modelSearch').addEventListener('input', (e) => renderModelList(e.target.value));
$('#modelList').addEventListener('click', (e) => {
  const fav = e.target.closest('[data-mfav]');
  if (fav) {
    e.stopPropagation();
    toggleFavoriteModel(fav.dataset.mfav || '');
    renderModelList($('#modelSearch').value || '');
    return;
  }
  const it = e.target.closest('.mitem');
  if (it) pickModel(it.dataset.id || '');
});
$('#modelCancel').onclick = () => $('#modelModal').classList.remove('show');
$('#modelModal').addEventListener('click', (e) => { if (e.target.id === 'modelModal') $('#modelModal').classList.remove('show'); });
$('#modelDefault').onclick = () => pickModel('');

// ---------- choice modal (effort / mode) ----------
let choiceHandler = null;
function openChoice(title, options, current, onPick) {
  $('#choiceTitle').textContent = title;
  choiceHandler = onPick;
  $('#choiceList').innerHTML = options.map((o) =>
    '<button class="choice-item' + (o.value === current ? ' sel' : '') + '" data-val="' + esc(o.value) + '">' +
    '<span class="cl">' + esc(o.label) + '</span>' + (o.desc ? '<span class="cd">' + esc(o.desc) + '</span>' : '') + '</button>'
  ).join('');
  $('#choiceModal').classList.add('show');
}
$('#choiceList').addEventListener('click', (e) => {
  const it = e.target.closest('.choice-item');
  if (!it) return;
  $('#choiceModal').classList.remove('show');
  if (choiceHandler) choiceHandler(it.dataset.val || '');
});
$('#choiceCancel').onclick = () => $('#choiceModal').classList.remove('show');
$('#choiceModal').addEventListener('click', (e) => { if (e.target.id === 'choiceModal') $('#choiceModal').classList.remove('show'); });

async function patchChat(obj) {
  if (!currentChatId || !meta) return;
  if (running) { toast(t('waitForTheAgentToFinishYouCan')); return; }
  try {
    const { chat } = await api(hp('/chats/' + currentChatId), { method: 'PATCH', body: JSON.stringify(obj) });
    meta = chat;
    updateHeader();
    if ('model' in obj || 'effort' in obj) loadChatOptions(currentChatId).catch(() => {});
    if ('name' in obj) loadChats().catch(() => {});
    if ('model' in obj || 'effort' in obj || 'permissionMode' in obj) {
      const c = chats.find((x) => x.id === meta.id); if (c) Object.assign(c, { model: meta.model, effort: meta.effort, permissionMode: meta.permissionMode });
    }
  } catch (e) { toast(e.message); }
}

$('#modelChip').onclick = () => { if (currentChatId && !running) openModelPicker('chat'); };
$('#effortChip').onclick = () => {
  if (!currentChatId || !meta) return;
  if (running) { toast(t('waitForTheAgentToFinishYouCan')); return; }
  const opts = [{ value: '', label: t('default'), desc: t('levelFromCmdcConfigDependsOnThe') }]
    .concat(effortChoices.map((v) => ({ value: v, label: v })));
  openChoice(t('reasoningEffort'), opts, meta.effort || '', (v) => patchChat({ effort: v }));
};
$('#permChip').onclick = () => {
  if (!currentChatId || !meta) return;
  if (running) { toast(t('waitForTheAgentToFinishYouCan')); return; }
  const opts = [
    { value: 'yolo', label: 'yolo', desc: t('noApprovalsBypass') },
    { value: 'accept-edits', label: 'accept-edits', desc: t('autoFileEditsDangerousCommandsAre') },
    { value: 'dont-ask', label: 'dont-ask', desc: t('neverAskButKeepSafetyGuards') },
    { value: 'plan', label: 'plan', desc: t('researchAndPlanningOnlyNoChanges') },
    { value: 'default', label: 'default', desc: t('askAboutEverything') },
  ];
  openChoice(t('permissionMode'), opts, meta.permissionMode || 'default', (v) => patchChat({ permissionMode: v }));
};

$('#renameBtn').onclick = async () => {
  if (!currentChatId || !meta) return;
  const name = prompt(t('chatName'), meta.name);
  if (name === null) return;
  await patchChat({ name });
};

$('#ncModelBtn').onclick = () => openModelPicker('new');

// ---------- sessions import modal ----------
let sessionsProjectId = null;
async function loadProjectSessions() {
  if (!sessionsProjectId) return;
  try {
    const j = await hapi('/projects/' + sessionsProjectId + '/sessions');
    const list = j.sessions || [];
    if (!list.length) { $('#sessionsList').innerHTML = '<div class="mempty">' + t('noCmdcSessionsInThisProject') + '</div>'; return; }
    $('#sessionsList').innerHTML = list.map((s) => {
      const d = s.updatedAt ? new Date(s.updatedAt).toLocaleString(LANG === 'en' ? 'en-US' : 'ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
      return '<div class="sess-item"><div class="sess-main"><div class="sess-title">' + esc(s.title || t('untitled')) + '</div><div class="sess-sub">' + esc(d) + ' · ' + esc(String(s.sessionId).slice(0, 8)) + '</div></div>' +
        (s.importedChatId ? '<button class="btn" data-openchat="' + esc(s.importedChatId) + '">' + t('open') + '</button>' : '<button class="btn primary" data-importsession="' + esc(s.sessionId) + '" data-sesstitle="' + esc(s.title || '') + '">' + t('import') + '</button>') + '</div>';
    }).join('');
  } catch (e) { $('#sessionsList').innerHTML = '<div class="mempty">' + esc(e.message) + '</div>'; }
}
async function openSessionsModal(pid) {
  sessionsProjectId = pid;
  $('#sessionsList').innerHTML = '<div class="mempty">' + t('loading2') + '</div>';
  $('#sessionsModal').classList.add('show');
  await loadProjectSessions();
}
$('#sessionsList').addEventListener('click', async (e) => {
  const open = e.target.closest('[data-openchat]');
  if (open) { $('#sessionsModal').classList.remove('show'); openChat(open.dataset.openchat); return; }
  const imp = e.target.closest('[data-importsession]');
  if (imp) {
    imp.disabled = true; imp.textContent = t('importing');
    try {
      const r = await hapi('/projects/' + sessionsProjectId + '/import-session', { method: 'POST', body: JSON.stringify({ sessionId: imp.dataset.importsession, title: imp.dataset.sesstitle || t('sessionImport') }) });
      $('#sessionsModal').classList.remove('show');
      await Promise.all([loadChats(), loadProjects()]);
      await openChat(r.chat.id);
      toast(r.existed ? t('sessionIsAlreadyOpen') : t('sessionImported'));
    } catch (err) { toast(err.message); imp.disabled = false; imp.textContent = t('import'); }
  }
});
$('#sessionsClose').onclick = () => $('#sessionsModal').classList.remove('show');
$('#sessionsRefresh').onclick = () => loadProjectSessions();
$('#sessionsModal').addEventListener('click', (e) => { if (e.target.id === 'sessionsModal') $('#sessionsModal').classList.remove('show'); });

// ---------- projects modal ----------
let browsePath = '';
let browseReq = 0;
async function browse(p) {
  const myReq = ++browseReq;
  const host = currentHost;
  try {
    const j = await api('/api/h/' + encodeURIComponent(host) + '/browse?path=' + encodeURIComponent(p || ''));
    if (myReq !== browseReq || host !== currentHost) return;
    browsePath = j.path;
    $('#bPath').textContent = j.path || t('drives');
    $('#bUp').dataset.parent = j.parent ?? '';
    $('#bUp').disabled = !j.path;
    $('#bList').innerHTML = j.dirs.length
      ? j.dirs.map((d) => '<div class="bdir" data-path="' + esc(d.path) + '">📁 ' + esc(d.name) + '</div>').join('')
      : '<div style="color:var(--muted);padding:8px 11px;font-size:12px">' + t('empty') + '</div>';
  } catch (e) {
    if (myReq !== browseReq || host !== currentHost) return;
    browsePath = '';
    $('#bPath').textContent = t('drives');
    $('#bUp').dataset.parent = '';
    $('#bUp').disabled = true;
    $('#bList').innerHTML = '<div style="color:var(--muted);padding:8px 11px;font-size:12px">' + esc(e.message) + '</div>';
  }
}
$('#bList').addEventListener('click', (e) => {
  const d = e.target.closest('.bdir');
  if (d) browse(d.dataset.path);
});
$('#bUp').onclick = () => browse($('#bUp').dataset.parent || '');
$('#bChoose').onclick = () => { if (browsePath) $('#npPath').value = browsePath; };

function openProjectModal() {
  $('#npErr').textContent = '';
  $('#npName').value = '';
  $('#npPath').value = browsePath || '';
  $('#projModal').classList.add('show');
  browse($('#npPath').value || '');
  setTimeout(() => $('#npPath').focus(), 50);
}
$('#npCancel').onclick = () => $('#projModal').classList.remove('show');
$('#projModal').addEventListener('click', (e) => { if (e.target.id === 'projModal') $('#projModal').classList.remove('show'); });
$('#npCreate').onclick = async () => {
  const p = $('#npPath').value.trim();
  if (!p) { $('#npErr').textContent = t('specifyAProjectFolder'); return; }
  $('#npErr').textContent = '';
  try {
    const j = await hapi('/projects', { method: 'POST', body: JSON.stringify({ path: p, name: $('#npName').value }) });
    $('#projModal').classList.remove('show');
    await loadProjects();
    if (j.existed) toast(t('projectAlreadyExistedSelectedIt'));
    openNewChatModal(j.project.id);
  } catch (e) { $('#npErr').textContent = e.message; }
};

// ---------- new chat modal ----------
function fillProjectSelect(selectedId) {
  const sel = $('#ncProject');
  if (!projects.length) { sel.innerHTML = '<option value="">' + t('noProjects') + '</option>'; return; }
  sel.innerHTML = projects.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name) + ' — ' + esc(p.path) + '</option>').join('');
  const want = selectedId || lastProjectId;
  if (want && projects.some((p) => p.id === want)) sel.value = want;
}
function openNewChatModal(preselectProjectId) {
  if (!projects.length) { toast(t('addAProjectFolderFirst')); openProjectModal(); return; }
  $('#ncErr').textContent = '';
  $('#ncName').value = '';
  ncModelValue = '';
  $('#ncPerm').value = 'yolo';
  $('#ncEffort').value = '';
  fillProjectSelect(preselectProjectId);
  $('#newModal').classList.add('show');
  getModels().then(updateNcModelBtn).catch(() => updateNcModelBtn());
  setTimeout(() => $('#ncName').focus(), 50);
}
$('#newChatBtn').onclick = () => openNewChatModal();
$('#newProjectBtn').onclick = () => openProjectModal();
$('#ncNewProjectLink').onclick = () => { $('#newModal').classList.remove('show'); openProjectModal(); };
$('#ncCancel').onclick = () => $('#newModal').classList.remove('show');
$('#newModal').addEventListener('click', (e) => { if (e.target.id === 'newModal') $('#newModal').classList.remove('show'); });
$('#ncCreate').onclick = async () => {
  const projectId = $('#ncProject').value;
  if (!projectId) { $('#ncErr').textContent = t('selectAProject'); return; }
  $('#ncErr').textContent = '';
  try {
    const { chat } = await api(hp('/chats'), {
      method: 'POST',
      body: JSON.stringify({ projectId, name: $('#ncName').value, model: ncModelValue, effort: $('#ncEffort').value, permissionMode: $('#ncPerm').value }),
    });
    lastProjectId = chat.projectId || projectId;
    try { localStorage.setItem('cmdc_last_project', lastProjectId); } catch {}
    $('#newModal').classList.remove('show');
    await Promise.all([loadChats(), loadProjects()]);
    await openChat(chat.id);
    inputEl.focus();
  } catch (e) { $('#ncErr').textContent = e.message; }
};

// ---------- compare models ----------
let cmpProjectId = null, cmpModel = ['', ''], cmpRunning = false, cmpSides = null, cmpRenderQueued = false;
function updateCmpButtons() {
  $('#cmpModel1Btn').textContent = cmpModel[0] ? modelDisplayName(cmpModel[0]) : t('default');
  $('#cmpModel2Btn').textContent = cmpModel[1] ? modelDisplayName(cmpModel[1]) : t('default');
}
function openCompare() {
  if (!projects.length) { toast(t('addAProjectFirst')); return; }
  const pid = (meta && meta.projectId) || lastProjectId || projects[0].id;
  const proj = projects.find((p) => p.id === pid) || projects[0];
  cmpProjectId = proj.id;
  $('#cmpProject').textContent = proj.name + ' — ' + proj.path;
  cmpModel = [(meta && meta.model) || '', ''];
  updateCmpButtons();
  let lastUser = '';
  for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i].role === 'user') { lastUser = msgs[i].text || ''; break; } }
  $('#cmpPrompt').value = lastUser;
  if (!cmpSides) $('#cmpGrid').innerHTML = '';
  $('#compareModal').classList.add('show');
}
function scheduleCompareRender() {
  if (cmpRenderQueued) return;
  cmpRenderQueued = true;
  requestAnimationFrame(() => { cmpRenderQueued = false; renderCompare(); });
}
function renderCompare() {
  if (!cmpSides) return;
  $('#cmpGrid').innerHTML = cmpSides.map((s) => {
    const stCls = s.status === 'running' ? 'run' : (s.status === 'done' ? 'done' : (s.status === 'error' ? 'err' : ''));
    const stTxt = s.status === 'running' ? t('replying') : (s.status === 'done' ? t('done') : (s.status === 'error' ? t('error') : '…'));
    const tools = (s.tools || []).length ? '<div class="ctools">🔧 ' + esc(s.tools.join(', ')) + '</div>' : '';
    return '<div class="cmp-col"><div class="chead"><span class="cname" title="' + esc(s.model || 'default') + '">' + esc(modelDisplayName(s.model)) + '</span><span class="cstatus ' + stCls + '">' + stTxt + '</span></div>' +
      '<div class="cmp-body">' + (s.think ? '<div class="cthink">💭 ' + esc(s.think.replace(/\s+/g, ' ').slice(0, 200)) + '…</div>' : '') +
      '<div class="md">' + (s.error ? '<span class="cerr">' + esc(s.error) + '</span>' : md(s.text || '')) + '</div>' + tools + '</div>' +
      '<div class="cmp-foot"><span class="cstats">' + esc(s.stats || '') + '</span>' + (s.chatId ? '<button class="btn" data-cmpchat="' + esc(s.chatId) + '">' + t('openChat') + '</button>' : '') + '</div></div>';
  }).join('');
}
async function runCompareSide(side, prompt, host) {
  try {
    const { chat } = await hapi('/chats', { method: 'POST', body: JSON.stringify({ projectId: cmpProjectId, name: t('comparison') + modelDisplayName(side.model), model: side.model || undefined, permissionMode: 'yolo' }) });
    side.chatId = chat.id; side.status = 'running'; scheduleCompareRender();
    const res = await fetch('/api/h/' + encodeURIComponent(host) + '/chats/' + chat.id + '/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token }, body: JSON.stringify({ text: prompt }),
    });
    if (!res.ok) { side.error = 'HTTP ' + res.status; side.status = 'error'; renderCompare(); return; }
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1); if (!line) continue;
        let r; try { r = JSON.parse(line); } catch { continue; }
        if (r.kind === 'error') side.error = r.message;
        else if (r.kind === 'cmdc') {
          const p = r.payload || {};
          if (p.type === 'result') {
            side.status = p.subtype === 'error' ? 'error' : 'done';
            if (p.error) side.error = String(p.error);
            side.final = p.finalText || side.text;
            const u = p.usage || {};
            side.stats = '↑' + fmtTok(u.inputTokens) + ' ↓' + fmtTok(u.outputTokens) + (p.durationMs ? ' · ' + (p.durationMs / 1000).toFixed(1) + ' ' + t('s') : '');
          } else if (p.event) {
            const ev = p.event;
            if (ev.type === 'text_delta') side.text += ev.delta || '';
            else if (ev.type === 'thinking_delta') side.think = (side.think || '') + (ev.delta || '');
            else if (ev.type === 'tool_queued') side.tools.push(ev.toolName || 'tool');
          }
        }
        scheduleCompareRender();
      }
    }
    if (side.status === 'running') side.status = 'done';
  } catch (e) { side.error = e.message || String(e); side.status = 'error'; }
  renderCompare();
}
$('#compareBtn').onclick = openCompare;
$('#cmpClose').onclick = () => $('#compareModal').classList.remove('show');
$('#compareModal').addEventListener('click', (e) => { if (e.target.id === 'compareModal') $('#compareModal').classList.remove('show'); });
$('#cmpModel1Btn').onclick = () => openModelPicker('cmp1');
$('#cmpModel2Btn').onclick = () => openModelPicker('cmp2');
$('#cmpRun').onclick = async () => {
  if (cmpRunning) { toast(t('waitTheComparisonIsRunning')); return; }
  const prompt = $('#cmpPrompt').value.trim();
  if (!prompt) { toast(t('enterAPrompt')); return; }
  if (!cmpProjectId) { toast(t('noProject2')); return; }
  cmpRunning = true; $('#cmpRun').disabled = true;
  const host = currentHost;
  cmpSides = [0, 1].map((i) => ({ model: cmpModel[i], text: '', think: '', tools: [], status: 'queued', stats: '', error: null, chatId: null }));
  renderCompare();
  try { await Promise.all(cmpSides.map((s) => runCompareSide(s, prompt, host))); }
  catch {}
  cmpRunning = false; $('#cmpRun').disabled = false;
  loadChats().catch(() => {}); loadProjects().catch(() => {});
};
$('#cmpGrid').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cmpchat]');
  if (!b) return;
  $('#compareModal').classList.remove('show');
  loadChats().then(() => openChat(b.dataset.cmpchat)).catch(() => openChat(b.dataset.cmpchat));
});

// ---------- search modal ----------
let searchTimer = null;
function openSearch() {
  $('#searchModal').classList.add('show');
  $('#searchQ').value = '';
  $('#searchRes').innerHTML = '<div class="mempty">' + t('startTypingAQueryAtLeast2') + '</div>';
  setTimeout(() => $('#searchQ').focus(), 30);
}
$('#sideSearch').onclick = openSearch;
$('#searchModal').addEventListener('click', (e) => { if (e.target.id === 'searchModal') $('#searchModal').classList.remove('show'); });
function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function highlight(text, q) {
  const escaped = esc(text);
  const re = new RegExp('(' + escRe(esc(q)) + ')', 'ig');
  return escaped.replace(re, '<mark>$1</mark>');
}
$('#searchQ').addEventListener('input', (e) => {
  const q = e.target.value.trim();
  clearTimeout(searchTimer);
  if (q.length < 2) { $('#searchRes').innerHTML = '<div class="mempty">' + t('startTypingAQueryAtLeast2') + '</div>'; return; }
  $('#searchRes').innerHTML = '<div class="mempty">' + t('searching') + '</div>';
  searchTimer = setTimeout(async () => {
    try {
      const j = await api(hp('/search?q=' + encodeURIComponent(q)));
      if (e.target.value.trim() !== q) return;
      const list = j.results || [];
      if (!list.length) { $('#searchRes').innerHTML = '<div class="mempty">' + t('nothingFound') + '</div>'; return; }
      $('#searchRes').innerHTML = list.map((r) => {
        const roleIco = r.role === 'user' ? '👤' : (r.role === 'assistant' ? '🤖' : '💬');
        const d = r.ts ? new Date(r.ts).toLocaleString(LANG === 'en' ? 'en-US' : 'ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
        return '<div class="sres" data-schat="' + esc(r.chatId) + '" data-srole="' + esc(r.role || '') + '"><div class="sres-top"><span class="sres-role">' + roleIco + '</span><span class="sres-chat">' + esc(r.name) + '</span>' + (r.project ? '<span class="sres-proj">' + esc(r.project) + '</span>' : '') + '<span class="sres-proj">' + esc(d) + '</span></div>' + (r.snippet ? '<div class="sres-snip">' + highlight(r.snippet, q) + '</div>' : '') + '</div>';
      }).join('');
    } catch (err) { $('#searchRes').innerHTML = '<div class="mempty">' + esc(err.message) + '</div>'; }
  }, 250);
});
$('#searchRes').addEventListener('click', (e) => {
  const it = e.target.closest('[data-schat]');
  if (!it) return;
  openSearchResult(it);
});
async function openSearchResult(it) {
  const query = ($('#searchQ').value || '').trim();
  $('#searchModal').classList.remove('show');
  await openChat(it.dataset.schat);
  const role = it.dataset.srole || '';
  if (query && (role === 'user' || role === 'assistant')) openChatFind(query);
}
$('#searchQ').addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#searchModal').classList.remove('show'); if (e.key === 'Enter') { const first = $('#searchRes .sres'); if (first) openSearchResult(first); } });

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && currentChatId) { e.preventDefault(); openChatFind(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openSearch(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); openNewChatModal(); }
  else if ((e.ctrlKey || e.metaKey) && e.key === '/') { e.preventDefault(); inputEl.focus(); }
  else if (e.key === 'Escape') {
    const open = [...document.querySelectorAll('.overlay.show')].pop();
    if (open) open.classList.remove('show');
    else if ($('#gitDrawer').classList.contains('open') || $('#filesDrawer').classList.contains('open')) {
      $('#gitDrawer').classList.remove('open'); $('#filesDrawer').classList.remove('open'); $('#drawerBackdrop').classList.remove('show');
    }
    else if (!$('#chatFindBar').classList.contains('hidden')) closeChatFind();
  }
});

// ---------- taste modal ----------
function tasteLabel(f) {
  if (f.scope === 'global') return t('tasteGlobalLabel');
  if (f.scope === 'project') return t('project2') + ': ' + String(f.label || '').replace(/^(Проект|Project):\s*/, '');
  return f.label || '';
}
function tasteFileHtml(f) {
  return '<div class="taste-file" data-taste-scope="' + f.scope + '">' +
    '<div class="taste-head"><span class="ttitle">' + esc(tasteLabel(f)) + '</span>' +
    '<span class="taste-badge ' + (f.enabled ? 'on' : 'off') + '">' + (f.enabled ? t('learningOn') : t('learningOff')) + '</span>' +
    '<button class="btn" data-taste-toggle="' + (f.enabled ? 'disable' : 'enable') + '" data-taste-scope="' + f.scope + '">' + (f.enabled ? t('disable') : t('enable')) + '</button></div>' +
    '<div class="taste-path">' + esc(f.path) + (f.exists ? '' : ' · ' + t('fileDoesNotExistYet')) + '</div>' +
    (f.content && f.content.trim()
      ? '<div class="taste-preview md">' + md(f.content) + '</div>'
      : '<div class="mempty" style="padding:6px 2px">' + t('nothingYetTheAgentHasnTRemembered') + '</div>') +
    '<details><summary style="cursor:pointer;color:var(--muted);font-size:12px;margin-bottom:6px">✎ ' + t('editSource') + '</summary>' +
    '<textarea class="taste-edit" data-taste-text="' + f.scope + '">' + esc(f.content || '') + '</textarea>' +
    '<div style="display:flex;justify-content:flex-end;margin-top:6px"><button class="btn primary" data-taste-save="' + f.scope + '">' + t('save') + '</button></div>' +
    '</details></div>';
}
async function loadTaste() {
  const body = $('#tasteBody');
  body.innerHTML = '<div class="mempty">' + t('loading2') + '</div>';
  try {
    const j = await hapi('/taste?chatId=' + encodeURIComponent(currentChatId || ''));
    body.innerHTML = j.files.map(tasteFileHtml).join('') +
      '<div class="ctx-note">' + t('tasteIsStoredInMarkdownFilesThe') + '</div>';
  } catch (e) { body.innerHTML = '<div class="mempty">' + esc(e.message) + '</div>'; }
}
async function openTasteModal() {
  $('#tasteModal').classList.add('show');
  await loadTaste();
}
$('#tasteBtn').onclick = openTasteModal;
$('#tasteClose').onclick = () => $('#tasteModal').classList.remove('show');
$('#tasteModal').addEventListener('click', (e) => { if (e.target.id === 'tasteModal') $('#tasteModal').classList.remove('show'); });
$('#tasteBody').addEventListener('click', async (e) => {
  const save = e.target.closest('[data-taste-save]');
  if (save) {
    const scope = save.dataset.tasteSave;
    const ta = $('#tasteBody textarea[data-taste-text="' + scope + '"]');
    try {
      await hapi('/taste/save', { method: 'POST', body: JSON.stringify({ scope, chatId: currentChatId || '', content: ta ? ta.value : '' }) });
      toast(t('tasteSaved'));
      await loadTaste();
    } catch (err) { toast(err.message); }
    return;
  }
  const tg = e.target.closest('[data-taste-toggle]');
  if (tg) {
    try {
      await hapi('/taste/toggle', { method: 'POST', body: JSON.stringify({ action: tg.dataset.tasteToggle, scope: tg.dataset.tasteScope, chatId: currentChatId || '' }) });
      toast(tg.dataset.tasteToggle === 'disable' ? t('tasteLearningDisabled') : t('tasteLearningEnabled'));
      await loadTaste();
    } catch (err) { toast(err.message); }
  }
});

// ---------- stats modal ----------
function fmtUsd(n) { return fmtCost(n, 'USD'); }
function renderStats(d) {
  const totals = d.totals || {};
  const card = (label, val, sub) => '<div class="stat-card"><div class="sv">' + val + '</div><div class="sl">' + label + '</div>' + (sub ? '<div class="ss">' + sub + '</div>' : '') + '</div>';
  let html = '<div class="stat-cards">' +
    card(t('chats'), totals.chats || 0) +
    card(t('requests'), totals.turns || 0) +
    card(t('tokens'), '↑' + fmtTok(totals.inputTokens || 0) + ' ↓' + fmtTok(totals.outputTokens || 0), t('cache') + fmtTok(totals.cacheReadTokens || 0)) +
    card(t('cost'), fmtUsd(totals.cost), Math.round((totals.durationMs || 0) / 1000) + ' ' + t('ofAgentWork')) +
    '</div>';
  const days = (d.byDay || []).slice(-14);
  if (days.length) {
    const max = Math.max(...days.map((x) => x.inputTokens + x.outputTokens), 1);
    html += '<div class="set-h">' + t('byDay') + '</div><div class="chart">' + days.map((x) => {
      const v = x.inputTokens + x.outputTokens;
      const h = Math.max(3, Math.round(v / max * 110));
      return '<div class="cbar-wrap" title="' + esc(x.date + ': ↑' + fmtTok(x.inputTokens) + ' ↓' + fmtTok(x.outputTokens) + (x.cost ? ' ' + fmtUsd(x.cost) : '')) + '"><div class="cbar" style="height:' + h + 'px"></div><div class="cdate">' + esc(String(x.date).slice(5)) + '</div></div>';
    }).join('') + '</div>';
  }
  const table = (title, rows, key) => '<div class="set-h">' + title + '</div>' + (rows && rows.length
    ? rows.map((r) => { const name = key === 'project' && (r[key] === 'Без проекта' || r[key] === 'No project') ? t('noProject') : r[key]; return '<div class="strow"><span class="stname">' + esc(name) + '</span><span class="stval">' + (r.turns || 0) + ' ' + t('req') + fmtTok(r.inputTokens) + ' ↓' + fmtTok(r.outputTokens) + ' · ' + fmtUsd(r.cost) + '</span></div>'; }).join('')
    : '<div class="mempty">' + t('noData') + '</div>');
  html += table(t('byModel'), d.byModel, 'model');
  html += table(t('byProject'), d.byProject, 'project');
  $('#statsBody').innerHTML = html;
}
$('#statsBtn').onclick = async () => {
  const h = hosts.find((x) => x.id === currentHost);
  $('#statsHostName').textContent = h ? '(' + hostDisplayName(h) + ')' : '';
  $('#statsModal').classList.add('show');
  $('#statsBody').innerHTML = '<div class="mempty">' + t('calculating') + '</div>';
  try { renderStats(await hapi('/stats')); }
  catch (e) { $('#statsBody').innerHTML = '<div class="mempty">' + esc(e.message) + '</div>'; }
};
$('#statsClose').onclick = () => $('#statsModal').classList.remove('show');
$('#statsModal').addEventListener('click', (e) => { if (e.target.id === 'statsModal') $('#statsModal').classList.remove('show'); });

// ---------- settings panel ----------
let settingsTab = 'overview';
$('#settingsBtn').onclick = () => {
  const h = hosts.find((x) => x.id === currentHost);
  $('#setHostName').textContent = h ? '(' + hostDisplayName(h) + ')' : '';
  $('#settingsModal').classList.add('show');
  loadSettingsTab(settingsTab);
};
$('#setClose').onclick = () => $('#settingsModal').classList.remove('show');
$('#settingsModal').addEventListener('click', (e) => { if (e.target.id === 'settingsModal') $('#settingsModal').classList.remove('show'); });
$('#setTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) loadSettingsTab(b.dataset.tab); });

async function settingsPost(path, body) {
  try {
    const r = await hapi(path, { method: 'POST', body: JSON.stringify(body) });
    toast(t('done2'));
    return r;
  } catch (e) { toast(e.message); throw e; }
}

async function loadSettingsTab(tab) {
  settingsTab = tab;
  document.querySelectorAll('#setTabs button').forEach((b) => b.classList.toggle('sel', b.dataset.tab === tab));
  const body = $('#setBody');
  body.innerHTML = '<div class="mempty">' + t('loading2') + '</div>';
  try {
    if (tab === 'overview') {
      const d = await hapi('/settings/overview');
      body.innerHTML = '<div class="set-sec"><div class="set-h">' + t('account') + '</div><pre class="set-pre">' + esc(d.whoami || '') + '</pre></div>' +
        '<div class="set-sec"><div class="set-h">' + t('status') + '</div><pre class="set-pre">' + esc(d.status || '') + '</pre></div>' +
        '<div class="set-sec"><div class="set-h">' + t('system') + '</div><pre class="set-pre">' + esc(d.info || '') + '</pre></div>';
    } else if (tab === 'mcp') {
      const d = await hapi('/settings/mcp');
      body.innerHTML = '<pre class="set-pre">' + esc(d.text || '') + '</pre>' +
        '<div class="set-form"><div class="set-h">' + t('addMCPServer') + '</div>' +
        '<div class="row"><div class="field"><label>' + t('name2') + '</label><input id="mfName"></div><div class="field"><label>' + t('transport') + '</label><select id="mfTransport"><option value="http">http</option><option value="stdio">stdio</option></select></div><div class="field"><label>Scope</label><select id="mfScope"><option value="user">user</option><option value="local">local</option><option value="project">project</option></select></div></div>' +
        '<div class="field"><label>' + t('urlForHttp') + '</label><input id="mfUrl" placeholder="https://..."></div>' +
        '<div class="field" id="mfStdWrap" style="display:none"><label>' + t('commandForStdio') + '</label><input id="mfCommand" placeholder="npx -y @modelcontextprotocol/server-..."></div>' +
        '<div class="field"><label>' + t('envKEYValueOnePerLine') + '</label><textarea id="mfEnv" rows="2"></textarea></div>' +
        '<div class="field"><label>' + t('headersNameValueOnePerLine') + '</label><textarea id="mfHeaders" rows="2"></textarea></div>' +
        '<div class="modal-actions" style="margin-top:4px"><button class="btn primary" id="mfAdd">' + t('add') + '</button></div></div>' +
        '<div class="set-form"><div class="set-h">' + t('removeMCPServer') + '</div><div class="row"><div class="field"><input id="mfDelName" placeholder="' + t('serverName') + '"></div><button class="btn" id="mfDel" style="flex:0 0 auto;align-self:flex-end;margin-bottom:12px">' + t('delete') + '</button></div></div>';
      $('#mfTransport').onchange = (e) => { $('#mfStdWrap').style.display = e.target.value === 'stdio' ? '' : 'none'; };
      $('#mfAdd').onclick = async () => {
        try {
          await settingsPost('/settings/mcp', { action: 'add', name: $('#mfName').value, url: $('#mfUrl').value, transport: $('#mfTransport').value, scope: $('#mfScope').value, command: $('#mfCommand').value, env: $('#mfEnv').value, headers: $('#mfHeaders').value });
          loadSettingsTab('mcp');
        } catch {}
      };
      $('#mfDel').onclick = async () => {
        try { await settingsPost('/settings/mcp', { action: 'remove', name: $('#mfDelName').value }); loadSettingsTab('mcp'); } catch {}
      };
    } else if (tab === 'skills') {
      const d = await hapi('/settings/skills');
      body.innerHTML = '<pre class="set-pre">' + esc(d.text || '') + '</pre>' +
        '<div class="set-form"><div class="set-h">' + t('installSkillFromGitHub') + '</div>' +
        '<div class="field"><label>' + t('repository') + '</label><input id="skRepo" placeholder="' + t('ownerRepoOrOwnerRepoPath') + '"></div>' +
        '<label class="chk"><input type="checkbox" id="skGlobal" checked> ' + t('globalCommandcodeSkills') + '</label>' +
        '<div class="field"><label>' + t('specificSkillOptional') + '</label><input id="skName" placeholder="' + t('skillNameInTheRepo') + '"></div>' +
        '<div class="modal-actions" style="margin-top:4px"><button class="btn primary" id="skAdd">' + t('install') + '</button></div></div>' +
        '<div class="set-form"><div class="set-h">' + t('deleteSkill') + '</div><div class="row"><div class="field"><input id="skDelName" placeholder="' + t('skillName') + '"></div><label class="chk" style="margin:0 0 12px"><input type="checkbox" id="skDelGlobal"> ' + t('global') + '</label><button class="btn" id="skDel" style="flex:0 0 auto;align-self:flex-end;margin-bottom:12px">' + t('delete') + '</button></div></div>';
      $('#skAdd').onclick = async () => {
        try { await settingsPost('/settings/skills', { action: 'add', repo: $('#skRepo').value, global: $('#skGlobal').checked, skill: $('#skName').value }); loadSettingsTab('skills'); } catch {}
      };
      $('#skDel').onclick = async () => {
        try { await settingsPost('/settings/skills', { action: 'remove', name: $('#skDelName').value, global: $('#skDelGlobal').checked }); loadSettingsTab('skills'); } catch {}
      };
    } else if (tab === 'mods') {
      const d = await hapi('/settings/mods');
      body.innerHTML = '<pre class="set-pre">' + esc(d.text || '') + '</pre>' +
        '<div class="set-form"><div class="set-h">' + t('manageMods') + '</div>' +
        '<div class="field"><label>' + t('modNameSourceNpmOwnerRepoPath') + '</label><input id="mdName" placeholder="todos"></div>' +
        '<label class="chk"><input type="checkbox" id="mdGlobal"> ' + t('globalUserScope') + '</label>' +
        '<div class="ibuttons" style="margin-top:0"><button class="ibtn primary" id="mdEnable">' + t('enable') + '</button><button class="ibtn" id="mdDisable">' + t('disable') + '</button><button class="ibtn danger" id="mdRemove">' + t('delete') + '</button><button class="ibtn" id="mdAdd">' + t('install') + '</button></div></div>';
      const act = (action) => async () => {
        try { await settingsPost('/settings/mods', { action, name: $('#mdName').value, global: $('#mdGlobal').checked }); loadSettingsTab('mods'); } catch {}
      };
      $('#mdEnable').onclick = act('enable');
      $('#mdDisable').onclick = act('disable');
      $('#mdRemove').onclick = act('remove');
      $('#mdAdd').onclick = act('add');
    } else if (tab === 'taste') {
      const d = await hapi('/settings/taste');
      body.innerHTML = '<div class="set-sec"><div class="set-h">' + t('taste') + '</div>' +
        '<div class="mempty" style="padding:0 0 10px">' + t('viewAndEditWhatTheAgentRemembers') + '</div>' +
        '<button class="btn primary" id="openTasteBtn">' + t('openTasteEditor') + '</button></div>' +
        '<div class="set-h">' + t('tastePackagesCmdcTasteLs') + '</div><pre class="set-pre">' + esc(d.text || '') + '</pre>';
      $('#openTasteBtn').onclick = () => { $('#settingsModal').classList.remove('show'); openTasteModal(); };
    } else if (tab === 'providers') {
      const d = await hapi('/settings/providers');
      const list = d.providers || [];
      body.innerHTML = (list.length ? list.map((p) => '<div class="prov-card"><div><div class="pn2">' + esc(p.name || p.provider) + '</div><div class="pd2">' + esc(p.provider || '') + ' · ' + esc(p.description || '') + '</div></div><span class="' + (p.authenticated ? 'badge-ok' : 'badge-off') + '">' + (p.authenticated ? t('connected') : t('notConnected')) + '</span></div>').join('') : '<div class="mempty">' + esc(d.raw || t('noProvidersFound')) + '</div>') +
        '<div class="mempty">' + t('providerLoginAndBYOKAreConfigured') + ' <code>cmdc login</code>, <code>cmdc providers</code>.</div>';
    } else if (tab === 'cloud') {
      const d = await hapi('/settings/cloud');
      body.innerHTML = '<pre class="set-pre">' + esc(d.text || '') + '</pre>' +
        '<div class="set-form"><div class="set-h">' + t('stopCloudSession') + '</div><div class="row"><div class="field"><input id="clId" placeholder="session id"></div><button class="btn" id="clStop" style="flex:0 0 auto;align-self:flex-end;margin-bottom:12px">' + t('stop') + '</button></div></div>';
      $('#clStop').onclick = async () => { try { await settingsPost('/settings/cloud', { action: 'stop', sessionId: $('#clId').value }); loadSettingsTab('cloud'); } catch {} };
    } else if (tab === 'safety') {
      const d = await hapi('/settings/safety');
      const block = (title, obj) => '<div class="set-sec"><div class="set-h">' + title + '</div><pre class="set-pre">' + esc(obj == null ? t('noFile') : JSON.stringify(obj, null, 2)) + '</pre></div>';
      body.innerHTML = block('config.json', d.config) + block('trusted-projects.json', d.trustedProjects) + block('trusted-hooks.json', d.trustedHooks);
    }
  } catch (e) {
    body.innerHTML = '<div class="mempty">' + esc(e.message) + '</div>';
  }
}

// ---------- git panel ----------
function gitStatusInfo(xy) {
  if (xy === '??') return { label: 'U', cls: 'unt' };
  if (xy.includes('A')) return { label: 'A', cls: 'add' };
  if (xy.includes('D')) return { label: 'D', cls: 'del' };
  if (xy.includes('R')) return { label: 'R', cls: 'R' };
  if (xy.includes('M')) return { label: 'M', cls: 'mod' };
  return { label: xy.trim() || '?', cls: 'mod' };
}
let gitDiffText = '';
function renderUnifiedDiff(text) {
  if (!text.trim()) return '<div class="git-empty">' + t('noChanges') + '</div>';
  if (diffSplit) return '<div class="git-split">' + renderUnifiedRows(unifiedToRows(text)) + '</div>';
  const lines = text.split(/\r?\n/);
  const html = lines.map((l) => {
    let cls = '';
    if (l.startsWith('+++') || l.startsWith('---')) cls = 'h';
    else if (l.startsWith('@@')) cls = 'h';
    else if (l.startsWith('+')) cls = 'a';
    else if (l.startsWith('-')) cls = 'd';
    return '<span class="gdl ' + cls + '">' + esc(l) + '</span>';
  }).join('');
  return '<pre>' + html + '</pre>';
}
function renderGitDiff() {
  const el = $('#gitDiff');
  if (!el) return;
  el.innerHTML = '<div class="diff git-diff-head"><div class="diff-head"><span class="diff-path">' + esc(gitSelected) + '</span><span class="diff-actions">'
    + '<button type="button" class="diff-btn" data-git-copy-path="1" title="' + esc(t('copyPath')) + '">⧉ ' + esc(t('path')) + '</button>'
    + '<button type="button" class="diff-btn" data-git-copy-diff="1" title="' + esc(t('copyDiff')) + '">⧉ diff</button>'
    + '<button type="button" class="diff-btn' + (diffSplit ? ' on' : '') + '" data-git-split="1" title="' + esc(t('sideBySide')) + '">⇄</button>'
    + '</span></div></div>' + renderUnifiedDiff(gitDiffText);
}
let gitSelected = '';
async function loadGit() {
  if (!currentChatId) return;
  const host = currentHost, chatId = currentChatId;
  $('#gitFiles').innerHTML = '<div class="git-empty">' + t('loading2') + '</div>';
  $('#gitDiff').innerHTML = '';
  try {
    const j = await hapi('/chats/' + chatId + '/git');
    if (host !== currentHost || chatId !== currentChatId) return;
    if (!j.repo) { $('#gitBranch').textContent = ''; $('#gitFiles').innerHTML = '<div class="git-empty">' + t('folderIsNotAGitRepository') + '</div>'; return; }
    $('#gitBranch').textContent = j.branch + (j.upstream ? ' → ' + j.upstream : '') + (j.ahead ? ' ↑' + j.ahead : '') + (j.behind ? ' ↓' + j.behind : '');
    if (j.clean) { $('#gitFiles').innerHTML = '<div class="git-empty">' + t('workingTreeIsClean') + '</div>'; return; }
    $('#gitFiles').innerHTML = j.files.map((f) => {
      const info = gitStatusInfo(f.status);
      return '<div class="git-file' + (f.path === gitSelected ? ' sel' : '') + '" data-gpath="' + esc(f.path) + '"><span class="git-st ' + info.cls + '">' + info.label + '</span><span>' + esc(f.path) + '</span></div>';
    }).join('');
  } catch (e) { $('#gitFiles').innerHTML = '<div class="git-empty">' + esc(e.message) + '</div>'; }
}
$('#gitBtn').onclick = () => { $('#filesDrawer').classList.remove('open'); $('#gitDrawer').classList.add('open'); $('#drawerBackdrop').classList.add('show'); gitSelected = ''; loadGit(); };
$('#gitClose').onclick = () => { $('#gitDrawer').classList.remove('open'); $('#drawerBackdrop').classList.remove('show'); };
$('#gitRefresh').onclick = () => loadGit();
$('#gitFiles').addEventListener('click', async (e) => {
  const row = e.target.closest('[data-gpath]');
  if (!row || !currentChatId) return;
  gitSelected = row.dataset.gpath;
  for (const el of document.querySelectorAll('.git-file')) el.classList.toggle('sel', el.dataset.gpath === gitSelected);
  $('#gitDiff').innerHTML = '<div class="git-empty">' + t('loadingDiff') + '</div>';
  try {
    const j = await hapi('/chats/' + currentChatId + '/gitdiff?path=' + encodeURIComponent(gitSelected));
    gitDiffText = j.diff || '';
    renderGitDiff();
  } catch (err) { gitDiffText = ''; $('#gitDiff').innerHTML = '<div class="git-empty">' + esc(err.message) + '</div>'; }
});
$('#gitDiff').addEventListener('click', async (e) => {
  if (e.target.closest('[data-git-copy-path]')) {
    const ok = await copyText(gitSelected);
    toast(ok ? t('copied') : t('failedToCopy'));
    return;
  }
  if (e.target.closest('[data-git-copy-diff]')) {
    const ok = await copyText(gitDiffText);
    toast(ok ? t('copied') : t('failedToCopy'));
    return;
  }
  if (e.target.closest('[data-git-split]')) { toggleDiffSplit(); return; }
});
$('#gitCommit').onclick = async () => {
  if (!currentChatId) return;
  const message = $('#gitMsg').value.trim();
  if (!message) { toast(t('enterACommitMessage')); return; }
  const btn = $('#gitCommit'); btn.disabled = true;
  try {
    const r = await hapi('/chats/' + currentChatId + '/gitcommit', { method: 'POST', body: JSON.stringify({ message }) });
    toast(t('committed') + (r.out || '').split('\n')[0].slice(0, 90));
    $('#gitMsg').value = '';
    await loadGit();
  } catch (e) { toast(e.message); }
  btn.disabled = false;
};

// ---------- files panel ----------
let filesRel = '';
function fmtSize(n) { return n > 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : (n > 1024 ? Math.round(n / 1024) + ' KB' : n + ' B'); }
async function loadFiles(rel) {
  if (!currentChatId) return;
  const host = currentHost, chatId = currentChatId;
  filesRel = rel || '';
  $('#filesPreview').innerHTML = '';
  $('#filesList').innerHTML = '<div class="git-empty">' + t('loading2') + '</div>';
  try {
    const j = await hapi('/chats/' + chatId + '/tree?path=' + encodeURIComponent(filesRel));
    if (host !== currentHost || chatId !== currentChatId) return;
    filesRel = j.path || '';
    $('#filesPath').textContent = '/' + filesRel;
    let html = '';
    if (filesRel) html += '<div class="file-row" data-fdir="..">📁 .. <span style="color:var(--dim)">' + t('up') + '</span></div>';
    html += j.entries.map((e) => e.dir
      ? '<div class="file-row" data-fdir="' + esc((filesRel ? filesRel + '/' : '') + e.name) + '">📁 ' + esc(e.name) + '</div>'
      : '<div class="file-row" data-fpath="' + esc((filesRel ? filesRel + '/' : '') + e.name) + '">📄 ' + esc(e.name) + '<span class="fsize">' + fmtSize(e.size) + '</span></div>'
    ).join('');
    if (!j.entries.length) html = '<div class="git-empty">' + t('folderIsEmpty') + '</div>';
    $('#filesList').innerHTML = html;
  } catch (e) { $('#filesList').innerHTML = '<div class="git-empty">' + esc(e.message) + '</div>'; }
}
$('#filesBtn').onclick = () => { $('#gitDrawer').classList.remove('open'); $('#filesDrawer').classList.add('open'); $('#drawerBackdrop').classList.add('show'); loadFiles(''); };
$('#filesClose').onclick = () => { $('#filesDrawer').classList.remove('open'); $('#drawerBackdrop').classList.remove('show'); };
$('#drawerBackdrop').onclick = () => { $('#gitDrawer').classList.remove('open'); $('#filesDrawer').classList.remove('open'); $('#drawerBackdrop').classList.remove('show'); };
$('#filesRefresh').onclick = () => loadFiles(filesRel);
$('#filesList').addEventListener('click', async (e) => {
  const dir = e.target.closest('[data-fdir]');
  if (dir) {
    let p = dir.dataset.fdir;
    if (p === '..') p = filesRel.split('/').slice(0, -1).join('/');
    loadFiles(p);
    return;
  }
  const f = e.target.closest('[data-fpath]');
  if (!f || !currentChatId) return;
  const rel = f.dataset.fpath;
  $('#filesPreview').innerHTML = '<div class="git-empty">' + t('loadingFile') + '</div>';
  try {
    const j = await hapi('/chats/' + currentChatId + '/file?path=' + encodeURIComponent(rel));
    $('#filesPreview').innerHTML = '<div class="file-tools"><span class="fpath">' + esc(rel) + ' · ' + fmtSize(j.size) + '</span><button class="btn" id="fileInsert">' + t('insert') + '</button></div><pre class="file-view">' + esc(j.text || '') + '</pre>';
    $('#fileInsert').onclick = () => {
      const pos = inputEl.selectionStart ?? inputEl.value.length;
      const before = inputEl.value.slice(0, pos), after = inputEl.value.slice(pos);
      const ins = '@' + rel + ' ';
      inputEl.value = before + (before && !/\s$/.test(before) ? ' ' : '') + ins + after;
      inputEl.focus(); autoGrow();
      if (currentChatId) { try { localStorage.setItem('cmdc_draft_' + currentChatId, inputEl.value); } catch {} }
      toast(t('added') + '@' + rel);
    };
  } catch (err) { $('#filesPreview').innerHTML = '<div class="git-empty">' + esc(err.message) + '</div>'; }
});

// ---------- schedules ----------
async function loadSchedules() {
  if (!currentChatId) return;
  $('#schedList').innerHTML = '<div class="mempty">' + t('loading2') + '</div>';
  try {
    const j = await hapi('/chats/' + currentChatId + '/schedules');
    const list = j.schedules || [];
    if (!list.length) { $('#schedList').innerHTML = '<div class="mempty">' + t('noSchedulesForThisChat') + '</div>'; return; }
    $('#schedList').innerHTML = list.map((s) => {
      const d = new Date(s.nextAt).toLocaleString(LANG === 'en' ? 'en-US' : 'ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      return '<div class="sess-item"><div class="sess-main"><div class="sess-title">' + (s.enabled ? '' : '⏸ ') + t('everyMin', { n: s.intervalMin }) + '</div><div class="sess-sub">' + t('next') + esc(d) + ' · ' + esc((s.text || '').slice(0, 100)) + '</div></div>' +
        '<button class="btn" data-schtoggle="' + esc(s.id) + '" data-schen="' + (s.enabled ? '0' : '1') + '">' + (s.enabled ? t('pause') : t('on')) + '</button>' +
        '<button class="hitem-del" data-schdel="' + esc(s.id) + '" title="' + t('delete') + '">✕</button></div>';
    }).join('');
  } catch (e) { $('#schedList').innerHTML = '<div class="mempty">' + esc(e.message) + '</div>'; }
}
$('#schedBtn').onclick = () => { if (!currentChatId) return; $('#schedModal').classList.add('show'); loadSchedules(); };
$('#schedClose').onclick = () => $('#schedModal').classList.remove('show');
$('#schedModal').addEventListener('click', (e) => { if (e.target.id === 'schedModal') $('#schedModal').classList.remove('show'); });
$('#schPreset').onchange = (e) => { if (e.target.value) $('#schMin').value = e.target.value; };
$('#schAdd').onclick = async () => {
  const text = $('#schText').value.trim();
  const intervalMin = Number($('#schMin').value);
  if (!text) { toast(t('enterAPrompt')); return; }
  if (!intervalMin || intervalMin < 1) { toast(t('intervalMustBeAWholeNumberOf')); return; }
  try {
    await hapi('/chats/' + currentChatId + '/schedules', { method: 'POST', body: JSON.stringify({ text, intervalMin }) });
    $('#schText').value = '';
    toast(t('scheduleAdded'));
    loadSchedules();
  } catch (e) { toast(e.message); }
};
$('#schedList').addEventListener('click', async (e) => {
  const tg = e.target.closest('[data-schtoggle]');
  if (tg) {
    try { await hapi('/chats/' + currentChatId + '/schedules/' + tg.dataset.schtoggle, { method: 'PATCH', body: JSON.stringify({ enabled: tg.dataset.schen === '1' }) }); loadSchedules(); } catch (err) { toast(err.message); }
    return;
  }
  const del = e.target.closest('[data-schdel]');
  if (del) {
    try { await hapi('/chats/' + currentChatId + '/schedules/' + del.dataset.schdel, { method: 'DELETE' }); loadSchedules(); } catch (err) { toast(err.message); }
  }
});

// ---------- export ----------
function downloadFile(name, content, mime) {
  const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 500);
}
function chatToMarkdown() {
  const lines = [];
  lines.push('# ' + (meta ? meta.name : 'cmdc chat'));
  if (meta) {
    const proj = meta.projectId ? projects.find((p) => p.id === meta.projectId) : null;
    lines.push('- ' + t('project') + (proj ? proj.name + ' (' + proj.path + ')' : meta.cwd));
    lines.push('- ' + t('model2') + (meta.model || 'default'));
    lines.push('- Effort: ' + (meta.effort || 'default'));
    lines.push('- ' + t('exported') + new Date().toLocaleString(LANG === 'en' ? 'en-US' : 'ru-RU'));
  }
  lines.push('');
  for (const m of msgs) {
    if (m.role === 'user') {
      lines.push('## 👤 ' + t('user'));
      lines.push('');
      lines.push(m.text || '');
      if (m.attachments && m.attachments.length) lines.push('', t('attachments') + '\n' + m.attachments.map((a) => '- ' + a.name + (a.path ? t('atPath') + a.path : (a.file ? ' — ' + a.file : ''))).join('\n'));
      lines.push('');
    } else if (m.role === 'error') {
      lines.push('## ⚠ ' + t('error2'));
      lines.push('');
      lines.push(m.text || '');
      lines.push('');
    } else if (m.role === 'assistant') {
      lines.push('## 🤖 ' + t('agent'));
      lines.push('');
      for (const b of m.blocks) {
        if (b.type === 'text') lines.push(b.text, '');
        else if (b.type === 'thinking') { lines.push('<details><summary>' + t('thinking') + '</summary>', '', b.text, '', '</details>', ''); }
        else if (b.type === 'tool') lines.push('- ' + t('tool') + '`' + b.name + '` — ' + toolSummary(b));
        else if (b.type === 'interaction') {
          const tc = b.toolCall || {};
          lines.push('- ' + t('questionRequest') + (tc.title || '') + (b.resolved ? ' → ' + (b.outcome === 'cancelled' ? t('cancelled') : (b.chosen || t('selected'))) : t('noAnswer')));
        }
      }
      if (m.stats) lines.push('', '_' + m.stats + '_');
      lines.push('');
    }
  }
  return lines.join('\n');
}
function chatToJson(rawRecords) {
  const messages = msgs.map((m) => {
    if (m.role === 'user') {
      return { role: 'user', text: m.text || '', ...(m.attachments && m.attachments.length ? { attachments: m.attachments } : {}) };
    }
    if (m.role === 'error') return { role: 'error', text: m.text || '' };
    const out = { role: 'assistant', text: '', tools: [], interactions: [] };
    let thinking = '';
    for (const b of m.blocks || []) {
      if (b.type === 'text') out.text += (out.text ? '\n\n' : '') + (b.text || '');
      else if (b.type === 'thinking') thinking += (thinking ? '\n\n' : '') + (b.text || '');
      else if (b.type === 'tool') {
        const t = { name: b.name, input: b.input, status: b.status };
        if (b.result) t.result = b.result;
        if (b.diffs && b.diffs.length) t.diffs = b.diffs;
        out.tools.push(t);
      } else if (b.type === 'interaction') {
        const tc = b.toolCall || {};
        out.interactions.push({ title: tc.title || '', input: tc.rawInput || null, options: (b.options || []).map((o) => o.name), outcome: b.resolved ? (b.outcome || 'unknown') : 'pending', chosen: b.chosen || null });
      }
    }
    if (thinking) out.thinking = thinking;
    if (!out.tools.length) delete out.tools;
    if (!out.interactions.length) delete out.interactions;
    if (m.stats) out.stats = m.stats;
    return out;
  });
  return { exportedAt: new Date().toISOString(), meta, messages, events: rawRecords || [] };
}
$('#exportBtn').onclick = () => {
  if (!currentChatId || !meta) return;
  openChoice(t('exportChat'), [
    { value: 'md', label: 'Markdown (.md)', desc: t('dialogueTextToolsAndThinking') },
    { value: 'json', label: 'JSON (.json)', desc: t('allChatEventsAndMetadata') },
  ], '', async (v) => {
    const safe = (meta.name || 'chat').replace(/[^\wа-яА-ЯёЁ -]+/g, '_').slice(0, 60).trim() || 'chat';
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    try {
      if (v === 'md') {
        downloadFile(safe + '-' + stamp + '.md', chatToMarkdown(), 'text/markdown;charset=utf-8');
      } else {
        const j = await hapi('/chats/' + currentChatId + '?since=0');
        downloadFile(safe + '-' + stamp + '.json', JSON.stringify(chatToJson(j.records), null, 2), 'application/json');
      }
      toast(t('fileDownloaded'));
    } catch (e) { toast(e.message); }
  });
};

// ---------- hosts ----------
function applyHostUi(h) {
  const name = h ? hostDisplayName(h) : '';
  const btn = $('#hostBtn');
  $('#hostName').textContent = name;
  $('#hostDot').className = 'hdot ' + (h && h.reachable ? 'ok' : 'off');
  if (btn) btn.title = t('switchServer') + (name ? ' — ' + name + (h.reachable ? '' : ' · ' + t('offline')) : '');
}
async function loadHosts() {
  try {
    const j = await api('/api/hosts');
    hosts = j.hosts || [];
  } catch {
    hosts = [{ id: 'local', name: t('thisPC'), url: location.origin, local: true, reachable: true }];
  }
  if (!hosts.some((h) => h.id === currentHost)) currentHost = 'local';
  try { localStorage.setItem('cmdc_host', currentHost); } catch {}
  const h = hosts.find((x) => x.id === currentHost) || hosts[0];
  applyHostUi(h);
  return h;
}
let hostHealthTimer = null;
let hostHealthBusy = false;
async function refreshHostHealth() {
  if (!token || hostHealthBusy || document.hidden) return;
  hostHealthBusy = true;
  try {
    const prev = new Map(hosts.map((h) => [h.id, !!h.reachable]));
    const j = await api('/api/hosts');
    const next = j.hosts || [];
    hosts = next;
    let cur = hosts.find((h) => h.id === currentHost);
    if (!cur) {
      currentHost = 'local';
      try { localStorage.setItem('cmdc_host', 'local'); } catch {}
      cur = await loadHosts();
      await Promise.all([loadProjects(), loadChats()]);
      return;
    }
    applyHostUi(cur);
    if ($('#hostsModal').classList.contains('show')) renderHostsModal();
    const was = prev.get(cur.id);
    if (was === false && cur.reachable) {
      toast(t('hostReconnected', { name: hostDisplayName(cur) }));
      await loadHosts();
      await Promise.all([loadProjects(), loadChats()]);
      if (currentChatId) { loadChatOptions(currentChatId).catch(() => {}); if (!running) syncChatTail(); }
    } else if (was === true && cur.reachable === false) {
      toast(t('hostLost', { name: hostDisplayName(cur) }));
    }
  } catch {} finally { hostHealthBusy = false; }
}
function startHostHealth() {
  if (hostHealthTimer) return;
  hostHealthTimer = setInterval(refreshHostHealth, 15000);
}
function renderHostsModal() {
  $('#hostsList').innerHTML = hosts.map((h) =>
    '<div class="choice-item' + (h.id === currentHost ? ' sel' : '') + '" data-host="' + esc(h.id) + '">' +
    '<span class="cl"><span class="hdot ' + (h.reachable ? 'ok' : 'off') + '"></span>' + esc(hostDisplayName(h)) + (h.local ? '<span class="hbadge">' + t('local') + '</span>' : '') +
    (h.local ? '' : '<button class="hitem-del" data-delhost="' + esc(h.id) + '" title="' + t('removeServer') + '">✕</button>') + '</span>' +
    '<span class="cd">' + esc(h.url) + ' · ' + (h.reachable ? t('online') : t('offline')) + '</span></div>'
  ).join('');
}
async function switchHost(id) {
  if (id === currentHost) { $('#hostsModal').classList.remove('show'); return; }
  if (streaming) { toast(t('waitTheAgentIsReplying')); return; }
  stopPoll();
  currentHost = id;
  try { localStorage.setItem('cmdc_host', id); } catch {}
  currentChatId = null; meta = null; msgs = []; running = false; total = 0; sessionCommands = []; ctxUsage = null; planEntries = null; planHistory = []; planEdits = {}; pendingAttachments = [];
  browsePath = ''; closePopup(); closeDrawers();
  saveCurrentChatPref('');
  $('#hostsModal').classList.remove('show');
  streamEl = null; msgNodes = []; messagesMode = '';
  $('#messages').innerHTML = '<div class="loading">' + t('loading') + '</div>';
  await loadHosts();
  await Promise.all([loadProjects(), loadChats()]);
  updateHeader(); updateComposer(); render();
}
$('#hostBtn').onclick = async () => {
  try { await loadHosts(); } catch {}
  renderHostsModal();
  $('#hErr').textContent = '';
  $('#hName').value = ''; $('#hUrl').value = ''; $('#hToken').value = '';
  $('#hostsModal').classList.add('show');
};
$('#hostsList').addEventListener('click', async (e) => {
  const del = e.target.closest('[data-delhost]');
  if (del) {
    e.stopPropagation();
    if (!confirm(t('removeThisServerFromTheList'))) return;
    try { await api('/api/hosts/' + del.dataset.delhost, { method: 'DELETE' }); await loadHosts(); renderHostsModal(); } catch (err) { toast(err.message); }
    return;
  }
  const it = e.target.closest('[data-host]');
  if (it) switchHost(it.dataset.host);
});
$('#hostsClose').onclick = () => $('#hostsModal').classList.remove('show');
$('#hostsModal').addEventListener('click', (e) => { if (e.target.id === 'hostsModal') $('#hostsModal').classList.remove('show'); });
$('#hAdd').onclick = async () => {
  $('#hErr').textContent = '';
  const name = $('#hName').value.trim(), url = $('#hUrl').value.trim(), token = $('#hToken').value.trim();
  if (!url) { $('#hErr').textContent = t('enterAURL'); return; }
  try {
    const j = await api('/api/hosts', { method: 'POST', body: JSON.stringify({ name, url, token }) });
    await loadHosts();
    await switchHost(j.host.id);
    toast(t('serverAdded') + j.host.name);
  } catch (e) { $('#hErr').textContent = e.message; }
};

// ---------- background watcher (unread + notifications) ----------
function startWatcher() {
  if (watcherTimer) return;
  startHostHealth();
  watcherTimer = setInterval(async () => {
    if (!token || !hosts.length) return;
    try {
      const { chats: list } = await api(hp('/chats'));
      for (const c of list) {
        const key = currentHost + ':' + c.id;
        const prev = lastChatSnap[key];
        if (prev && prev.running && !c.running && c.id !== currentChatId) {
          const seen = seenMap()[key] || 0;
          if ((c.lastAt || 0) > seen) notify('cmdc · ' + c.name, t('agentFinishedResponding'));
        }
        lastChatSnap[key] = { running: !!c.running, lastAt: c.lastAt || 0 };
      }
      const sig = list.map((c) => c.id + ':' + (c.running ? 1 : 0) + ':' + (c.lastAt || 0) + ':' + (c.lastPreview || '') + ':' + (c.name || '')).join('|');
      if (sig !== sidebarSig) { chats = list; sidebarSig = sig; renderSidebar(); updateTitle(); syncCurrentMetaFromList(); }
      await syncChatTail();
    } catch {}
  }, 3000);
}
async function syncChatTail() {
  if (!currentChatId || streaming) return;
  const host = currentHost, id = currentChatId;
  try {
    const j = await fetchChat(total, host, id);
    if (host !== currentHost || id !== currentChatId) return;
    if (j.records && j.records.length) { for (const rec of j.records) applyRecord(rec); scheduleRender(); }
    if (typeof j.total === 'number') total = j.total;
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if (currentChatId) { markSeen(currentChatId); renderSidebar(); }
    refreshHostHealth();
  }
});

// ---------- theme ----------
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('cmdc_theme', theme); } catch {}
  const m = document.querySelector('meta[name="theme-color"]');
  if (m) m.setAttribute('content', theme === 'light' ? '#f5f7fb' : '#0b0d10');
  const b = $('#themeBtn');
  if (b) { b.textContent = theme === 'light' ? '☀️' : '🌙'; b.title = theme === 'light' ? t('darkTheme') : t('lightTheme'); }
}
$('#themeBtn').onclick = () => applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
const langBtnEl = $('#langBtn');
if (langBtnEl) {
  langBtnEl.textContent = LANG === 'en' ? 'RU' : 'EN';
  langBtnEl.onclick = () => {
    try { localStorage.setItem('cmdc_lang', LANG === 'en' ? 'ru' : 'en'); } catch {}
    location.reload();
  };
}
applyTheme(localStorage.getItem('cmdc_theme') || 'dark');
$('#logoutBtn').onclick = async () => {
  try { await fetch('/api/logout', { method: 'POST' }); } catch {}
  try { localStorage.removeItem('cmdc_web_token'); } catch {}
  token = '';
  location.reload();
};

// ---------- boot ----------
function verCmp(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number), pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x - y; }
  return 0;
}
async function loadVersionInfo() {
  try {
    const res = await fetch('/api/version', { headers: token ? { 'X-Auth-Token': token } : {}, cache: 'no-store' });
    if (!res.ok) return;
    const j = await res.json();
    if (!j || !j.latest || !j.version) return;
    if (verCmp(j.latest, j.version) <= 0) return;
    try { if (localStorage.getItem('cmdc_update_dismissed') === j.latest) return; } catch {}
    const el = $('#updateBanner');
    if (!el) return;
    el.innerHTML = '<span class="ub-text">' + esc(t('updateAvailableBanner', { latest: j.latest, current: j.version })) + '</span><code class="ub-cmd">npm install -g cmdc-web@latest</code><button type="button" class="ub-close" title="' + esc(t('close')) + '">✕</button>';
    el.classList.remove('hidden');
    el.querySelector('.ub-close').onclick = () => {
      el.classList.add('hidden');
      try { localStorage.setItem('cmdc_update_dismissed', j.latest); } catch {}
    };
  } catch {}
}
async function boot() {
  try {
    const params = new URLSearchParams(location.hash.slice(1));
    const h = params.get('host') || localStorage.getItem('cmdc_host');
    if (h) currentHost = h;
    await loadHosts();
    await Promise.all([loadProjects(), loadChats()]);
    loadVersionInfo();
    getModels().then(() => { updateHeader(); }).catch(() => {});
    const wanted = params.get('chat') || localStorage.getItem('cmdc_current_chat');
    if (wanted && chats.some((c) => c.id === wanted)) {
      await openChat(wanted);
    } else {
      updateHeader(); updateComposer(); render();
    }
  } catch (e) {
    if (!token) showAuth();
    updateHeader(); updateComposer(); render();
  }
}
boot();
updateNotifyBtn();
startWatcher();
