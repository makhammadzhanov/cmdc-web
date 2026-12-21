import { test } from 'node:test';
import assert from 'node:assert/strict';
import { esc, stripAnsi, verCmp, messagePlainText, messageQuoteText, quoteExcerpt } from '../public/lib/text.js';
import { md, highlightCode, codeLangInfo, splitTableRow, isTableSep, diffCodeHtml } from '../public/lib/markdown.js';
import { lcsDiffOps, opsToRows, unifiedToRows, renderSplitRows, renderUnifiedRows, diffToText, renderDiff } from '../public/lib/diff.js';

const tr = (k) => ({
  oldVersion: 'OLD', newVersion: 'NEW', copyPath: 'Copy path', path: 'Path',
  copyDiff: 'Copy diff', sideBySide: 'Side', copy: 'Copy', wrapLines: 'Wrap',
}[k] || k);

test('text helpers: escaping, versions, message text and quotes', () => {
  assert.equal(esc('<a href="x">&'), '&lt;a href=&quot;x&quot;&gt;&amp;');
  assert.equal(esc(null), '');
  assert.ok(verCmp('1.4.1', '1.4.0') > 0);
  assert.ok(verCmp('1.9.9', '1.10.0') < 0);
  assert.equal(verCmp('v1.4.0', '1.4.0'), 0);
  assert.equal(messagePlainText({ role: 'user', text: 'hi' }), 'hi');
  assert.equal(messagePlainText({ role: 'assistant', blocks: [{ type: 'thinking', text: 't' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), 'a\n\nb');
  assert.equal(messagePlainText({ role: 'assistant', blocks: [{ type: 'tool', name: 'x' }] }), '');
  assert.equal(messageQuoteText({ role: 'assistant', blocks: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), 'a\nb');
  assert.equal(quoteExcerpt('\nline1  \n\nline2\n'), 'line1\nline2');
  const long = quoteExcerpt('word '.repeat(100));
  assert.ok(long.endsWith('…'));
  assert.ok(long.length <= 281);
});

test('ansi: terminal color codes are stripped from command output', () => {
  const raw = '\u001b[32m/\u001b[39m tests/custom-profile.test.ts \u001b[2m(\u001b[22m\u001b[2m28\u001b[22m tests\u001b[2m)\u001b[22m';
  assert.equal(stripAnsi(raw), '/ tests/custom-profile.test.ts (28 tests)');
  assert.equal(stripAnsi('\u001b[31;1mfail\u001b[0m\nline'), 'fail\nline');
  assert.equal(stripAnsi('\u001b[?25lhide cursor\u001b[?25h'), 'hide cursor');
  assert.equal(stripAnsi('\u001b]8;;https://x\u0007link\u001b]8;;\u0007'), 'link');
  assert.equal(stripAnsi('plain'), 'plain');
  assert.equal(stripAnsi(null), '');
});

test('ansi: windows CLIXML stderr becomes readable lines', () => {
  const raw = ['git version 2.45.1.windows.1', 'v24.22.1\r', '11.19.1', '#< CLIXML\r', '<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">', '<S S="Error">_x001B_[31;1mgh: _x001B_[0m_x000D__x000A_</S>', '<S S="Error">_x001B_[31;1m_x001B_[36;1mLine |_x001B_[0m_x000D__x000A_</S>', '</Objs>'].join('\n');
  assert.equal(stripAnsi(raw), 'git version 2.45.1.windows.1\nv24.22.1\n11.19.1\ngh: \nLine |\n');
  assert.deepEqual(stripAnsi('a\r\nb\rc'), 'a\nb\nc');
});

test('markdown: tables, tasks, nested lists, quotes, inline formatting', () => {
  const table = md('| Name | Value |\n| --- | ---: |\n| a | **1** |\n| b | 2 |');
  assert.ok(table.includes('<div class="md-table-wrap"><table class="md-table">'));
  assert.ok(table.includes('style="text-align:right"'));
  assert.ok(table.includes('<b>1</b>'));
  assert.equal((table.match(/<tr>/g) || []).length, 3);

  const list = md('- [x] done\n- [ ] open\n- parent\n  - child\n    - grand\n');
  assert.ok(list.includes('type="checkbox" disabled checked'));
  assert.ok(list.includes('class="task done"'));
  assert.equal((list.match(/<ul>/g) || []).length, 3);
  assert.ok(list.includes('<li>parent<ul><li>child<ul><li>grand</li></ul></li></ul></li>'));

  const ordered = md('1. one\n2. two');
  assert.equal(ordered, '<ol><li>one</li><li>two</li></ol>');

  const rich = md('# Title\n\n---\n\n> q1\n> q2\n\n~~gone~~ https://example.com\n\n<script>x</script>');
  assert.ok(rich.includes('<div class="md-h md-h1">Title</div>'));
  assert.ok(rich.includes('<hr>'));
  assert.ok(rich.includes('<blockquote>q1<br>q2</blockquote>'));
  assert.ok(rich.includes('<del>gone</del>'));
  assert.ok(rich.includes('<a href="https://example.com" target="_blank" rel="noopener">https://example.com</a>'));
  assert.ok(!rich.includes('<script>'));
  assert.ok(rich.includes('&lt;script&gt;x&lt;/script&gt;'));
});

test('markdown: code blocks, wrap toggle, diff fences and language grammars', () => {
  const html = md('```js\nconst answer = 42; // note\n```', { t: tr, codeWrap: true });
  assert.ok(html.includes('class="code-wrap wrap"'));
  assert.ok(html.includes('data-wrap-code="1"'));
  assert.ok(html.includes('Wrap'));
  assert.ok(html.includes('data-copy-code="1"'));
  assert.ok(html.includes('tok-kw'));
  assert.ok(html.includes('tok-num'));
  assert.ok(html.includes('tok-com'));
  assert.ok(html.includes('class="code-lang">js<'));

  const nowrap = md('```py\nprint(1)\n```', { t: tr, codeWrap: false });
  assert.ok(!nowrap.includes('code-wrap wrap'));

  const diff = md('```diff\n--- a\n+++ b\n-old\n+new\n```', { t: tr });
  assert.ok(diff.includes('class="dl ctx"'));
  assert.ok(diff.includes('class="dl d"'));
  assert.ok(diff.includes('class="dl a"'));
  assert.equal(md('```js\nconst a = 1;\n```').includes('tok-kw'), true, 'md works without opts');
});

test('markdown: table helpers and extra grammars', () => {
  assert.deepEqual(splitTableRow('| a | b \\| c |'), ['a', 'b | c']);
  assert.equal(isTableSep('|---|---|'), true);
  assert.equal(isTableSep('| --- | :---: |'), true);
  assert.equal(isTableSep('| a | b |'), false);
  assert.ok(codeLangInfo('ruby').kw.has('def'));
  assert.ok(codeLangInfo('powershell').kw.has('FUNCTION') || codeLangInfo('powershell').ci);
  assert.ok(codeLangInfo('dockerfile').kw.has('FROM'));
  assert.equal(codeLangInfo('js').template, true);
  assert.ok(diffCodeHtml('+new\n-old\n@@ h').includes('dl a'));
  assert.ok(highlightCode('def hi\n  puts "x"\nend', 'ruby').includes('tok-kw'));
});

test('diff: line ops and side-by-side rows', () => {
  const ops = lcsDiffOps(['a', 'b', 'c'], ['a', 'x', 'c']);
  assert.deepEqual(ops, [['=', 'a'], ['-', 'b'], ['+', 'x'], ['=', 'c']]);
  const rows = opsToRows(ops);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { l: { text: 'a' }, r: { text: 'a' } });
  assert.deepEqual(rows[1], { l: { text: 'b', cls: 'd' }, r: { text: 'x', cls: 'a' } });
  assert.deepEqual(rows[2], { l: { text: 'c' }, r: { text: 'c' } });

  const addOnly = opsToRows(lcsDiffOps([], ['new1', 'new2']));
  assert.equal(addOnly.length, 2);
  assert.equal(addOnly[0].l, null);
  assert.equal(addOnly[0].r.cls, 'a');

  const text = diffToText({ path: 'a.txt', oldText: 'x\ny', newText: 'x\nz' });
  assert.equal(text, '--- a.txt\n+++ a.txt\n x\n-y\n+z\n');
  assert.ok(renderSplitRows(rows, { t: tr }).includes('OLD'));
  assert.ok(renderSplitRows(rows, { t: tr }).includes('>NEW<'));
  assert.ok(renderSplitRows(rows).includes('oldVersion'), 'falls back to keys without t');
});

test('diff: unified rows, line numbers and renderers', () => {
  const unified = [
    'diff --git a/f b/f',
    'index 111..222 100644',
    '--- a/f',
    '+++ b/f',
    '@@ -1,3 +1,3 @@',
    ' ctx',
    '-old',
    '+new',
    ' end',
  ].join('\n');
  const rows = unifiedToRows(unified + '\n');
  assert.equal(rows[0].meta, 'diff --git a/f b/f');
  assert.equal(rows[4].sep, '@@ -1,3 +1,3 @@');
  const ctxRow = rows[5];
  assert.deepEqual(ctxRow.l, { no: 1, text: 'ctx' });
  assert.deepEqual(ctxRow.r, { no: 1, text: 'ctx' });
  const pair = rows[6];
  assert.deepEqual(pair.l, { no: 2, text: 'old', cls: 'd' });
  assert.deepEqual(pair.r, { no: 2, text: 'new', cls: 'a' });
  assert.deepEqual(rows[7].l, { no: 3, text: 'end' });
  assert.deepEqual(rows[7].r, { no: 3, text: 'end' });

  const html = renderUnifiedRows(rows, { t: tr });
  assert.ok(html.includes('sbs-sep'));
  assert.ok(html.includes('sbs-meta'));
  assert.ok(html.includes('sbs-cell d'));
  assert.ok(html.includes('sbs-cell a'));

  const d = { path: 'a.txt', oldText: 'line1\nold', newText: 'line1\nnew' };
  const uni = renderDiff(d, 1, 2, 0, { t: tr, split: false });
  assert.ok(uni.includes('data-diff-mi="1" data-diff-bi="2" data-diff-di="0"'));
  assert.ok(uni.includes('data-copy-diff-path="1"'));
  assert.ok(uni.includes('data-copy-diff="1"'));
  assert.ok(uni.includes('class="diff-lines"'));
  assert.ok(!uni.includes('class="diff-split"'));
  const split = renderDiff(d, 1, 2, 0, { t: tr, split: true });
  assert.ok(split.includes('class="diff-split"'));
  assert.ok(split.includes('sbs-row'));
  assert.ok(split.includes('class="sbs-cell d"'));
  assert.ok(split.includes('class="sbs-cell a"'));
  assert.ok(split.includes('data-diff-split="1"'));
  assert.ok(!renderDiff({ path: 'x<y>', newText: 'a<b' }, undefined, undefined, undefined, { t: tr }).includes('data-diff-mi'));
  assert.ok(renderDiff({ path: 'x<y>', newText: 'a<b' }, undefined, undefined, undefined, { t: tr }).includes('x&lt;y&gt;'));
});
