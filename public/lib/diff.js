// Pure diff helpers shared by the web UI and unit tests.
import { esc } from './text.js';

export function lcsDiffOps(a, b) {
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
export function opsToRows(ops) {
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
export function splitCell(side) {
  if (!side) return '<div class="sbs-cell empty"></div>';
  return '<div class="sbs-cell' + (side.cls ? ' ' + side.cls : '') + '">' + (side.no != null ? '<span class="sbs-no">' + side.no + '</span>' : '') + '<span class="sbs-txt">' + esc(side.text) + '</span></div>';
}
export function renderSplitRows(rows, opts = {}) {
  const tr = (k) => (opts && typeof opts.t === 'function' ? opts.t(k) : k);
  const withHead = opts.withHead !== false;
  let h = '<div class="sbs">';
  if (withHead) h += '<div class="sbs-head"><span>' + esc(tr('oldVersion')) + '</span><span>' + esc(tr('newVersion')) + '</span></div>';
  for (const r of rows) h += '<div class="sbs-row">' + splitCell(r.l) + splitCell(r.r) + '</div>';
  return h + '</div>';
}
export function unifiedToRows(text) {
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
export function renderUnifiedRows(rows, opts = {}) {
  const tr = (k) => (opts && typeof opts.t === 'function' ? opts.t(k) : k);
  let h = '<div class="sbs"><div class="sbs-head"><span>' + esc(tr('oldVersion')) + '</span><span>' + esc(tr('newVersion')) + '</span></div>';
  for (const r of rows) {
    if (r.sep != null) { h += '<div class="sbs-sep">' + esc(r.sep) + '</div>'; continue; }
    if (r.meta != null) { h += '<div class="sbs-meta">' + esc(r.meta) + '</div>'; continue; }
    h += '<div class="sbs-row">' + splitCell(r.l) + splitCell(r.r) + '</div>';
  }
  return h + '</div>';
}
export function diffToText(d) {
  const path = d.path || 'file';
  const oldT = d.oldText != null ? String(d.oldText) : '';
  const newT = d.newText != null ? String(d.newText) : '';
  const ops = lcsDiffOps(oldT === '' ? [] : oldT.split('\n'), newT === '' ? [] : newT.split('\n'));
  let out = '--- ' + path + '\n+++ ' + path + '\n';
  for (const [op, line] of ops) out += (op === '=' ? ' ' : op) + line + '\n';
  return out;
}
export function renderDiff(d, mi, bi, di, opts = {}) {
  const tr = (k) => (opts && typeof opts.t === 'function' ? opts.t(k) : k);
  const diffSplit = !!(opts && opts.split);
  const path = d.path || 'file';
  let h = '<div class="diff"' + (mi != null ? ' data-diff-mi="' + mi + '" data-diff-bi="' + bi + '" data-diff-di="' + di + '"' : '') + '>';
  h += '<div class="diff-head"><span class="diff-path">' + esc(path) + '</span><span class="diff-actions">'
    + '<button type="button" class="diff-btn" data-copy-diff-path="1" title="' + esc(tr('copyPath')) + '">⧉ ' + esc(tr('path')) + '</button>'
    + '<button type="button" class="diff-btn" data-copy-diff="1" title="' + esc(tr('copyDiff')) + '">⧉ diff</button>'
    + '<button type="button" class="diff-btn' + (diffSplit ? ' on' : '') + '" data-diff-split="1" title="' + esc(tr('sideBySide')) + '">⇄</button>'
    + '</span></div>';
  if (diffSplit) {
    const oldT = d.oldText, newT = d.newText;
    let rows = [];
    if ((oldT == null || oldT === '') && (newT == null || newT === '')) rows = [];
    else if (oldT == null || oldT === '') rows = String(newT).split('\n').map((line) => ({ l: null, r: { text: line, cls: 'a' } }));
    else if (newT == null || newT === '') rows = String(oldT).split('\n').map((line) => ({ l: { text: line, cls: 'd' }, r: null }));
    else rows = opsToRows(lcsDiffOps(String(oldT).split('\n'), String(newT).split('\n')));
    h += '<div class="diff-split">' + renderSplitRows(rows, opts) + '</div>';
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
