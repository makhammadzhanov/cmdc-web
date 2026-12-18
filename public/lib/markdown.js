// Pure markdown renderer shared by the web UI and unit tests.
// opts: { t(key): string, codeWrap: boolean }
import { esc } from './text.js';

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
export function codeLangInfo(lang) {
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
export function highlightCode(code, lang) {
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
export function diffCodeHtml(code) {
  return String(code || '').split('\n').map((l) => {
    let cls = '';
    if (/^(\+\+\+|---|@@|diff |index )/.test(l)) cls = 'ctx';
    else if (l.startsWith('+')) cls = 'a';
    else if (l.startsWith('-')) cls = 'd';
    return '<span class="dl' + (cls ? ' ' + cls : '') + '">' + esc(l) + '</span>';
  }).join('');
}
export function codeBlockHtml(entry, opts = {}) {
  const tr = (k) => (opts && typeof opts.t === 'function' ? opts.t(k) : k);
  const lang = String(entry.lang || '').trim().slice(0, 24) || 'text';
  const code = entry.code || '';
  const isDiff = /^(diff|patch)$/i.test(lang);
  const body = isDiff ? diffCodeHtml(code) : highlightCode(code, lang);
  return '<div class="code-wrap' + (opts && opts.codeWrap ? ' wrap' : '') + '"><div class="code-head"><span class="code-lang">' + esc(lang) + '</span><span class="code-actions"><button type="button" class="code-btn" data-wrap-code="1" title="' + esc(tr('wrapLines')) + '">↵ ' + esc(tr('wrapLines')) + '</button><button type="button" class="code-copy" data-copy-code="1">⧉ ' + esc(tr('copy')) + '</button></span></div><pre class="code"><code>' + body + '</code></pre></div>';
}
export function splitTableRow(line) {
  let s = String(line || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}
export function isTableSep(line) {
  const s = String(line || '').trim();
  if (!s.includes('-') || !s.includes('|')) return false;
  return /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(s);
}
export function buildListHtml(items, inline) {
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
export function md(src, opts = {}) {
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
    if (ph) { flushPara(); out += codeBlockHtml(codes[+ph[1]], opts); continue; }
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
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => codeBlockHtml(codes[+i], opts));
  return out;
}
