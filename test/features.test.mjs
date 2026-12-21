import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, api, delay, launchChromeWithCdp } from './helpers.mjs';

test('security: secure cookie behind proxy, origin check and auth rate limit', async () => {
  const server = await startServer();
  try {
    let r = await api(server, '/api/chats', { headers: { 'X-Forwarded-Proto': 'https' } });
    assert.equal(r.res.status, 200);
    let sc = r.res.headers.get('set-cookie') || '';
    assert.match(sc, /; Secure/);
    r = await api(server, '/api/chats');
    sc = r.res.headers.get('set-cookie') || '';
    assert.ok(!/; Secure/.test(sc));

    r = await api(server, '/api/logout', { method: 'POST', headers: { Origin: 'https://evil.example' } }, false);
    assert.equal(r.res.status, 403);
    r = await api(server, '/api/logout', { method: 'POST', headers: { Origin: server.url } }, false);
    assert.equal(r.res.status, 200);
    r = await api(server, '/api/logout', { method: 'POST', headers: { Origin: 'https://public.example', 'X-Forwarded-Host': 'public.example' } }, false);
    assert.equal(r.res.status, 200);
    r = await api(server, '/api/chats', { headers: { Origin: 'https://evil.example' } });
    assert.equal(r.res.status, 200);
  } finally { await server.stop(); }

  const limited = await startServer({ env: { CMDC_AUTH_FAIL_LIMIT: '3', CMDC_AUTH_FAIL_WINDOW_MS: '1000' } });
  try {
    const wrong = { 'X-Auth-Token': 'wrong' };
    for (let i = 0; i < 3; i++) {
      const r = await api(limited, '/api/chats', { headers: wrong }, false);
      assert.equal(r.res.status, 401, 'attempt ' + (i + 1));
    }
    let r = await api(limited, '/api/chats', { headers: wrong }, false);
    assert.equal(r.res.status, 429);
    assert.ok(r.res.headers.get('retry-after'));
    r = await api(limited, '/api/chats');
    assert.equal(r.res.status, 429);
    await delay(1300);
    r = await api(limited, '/api/chats');
    assert.equal(r.res.status, 200);
  } finally { await limited.stop(); }
});

test('reliability: idle ACP process is closed and restarted on demand', async () => {
  const pidFile = path.join(os.tmpdir(), 'cmdc-web-pids-' + process.pid + '-' + Date.now() + '.txt');
  const server = await startServer({ env: { CMDC_ACP_IDLE_MS: '1200', STUB_ACP_PID_FILE: pidFile } });
  const readPids = () => { try { return fs.readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number); } catch { return []; } };
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    const projectDir = path.join(server.base, 'idle-project');
    fs.mkdirSync(projectDir, { recursive: true });
    const pj = await api(server, '/api/projects', { method: 'POST', body: JSON.stringify({ path: projectDir, name: 'Idle Project' }) });
    const cj = await api(server, '/api/chats', { method: 'POST', body: JSON.stringify({ projectId: pj.json.project.id, name: 'Idle Chat' }) });
    const cid = cj.json.chat.id;
    await api(server, '/api/chats/' + cid + '/options');
    for (let i = 0; i < 30 && readPids().length < 1; i++) await delay(100);
    const firstPid = readPids()[0];
    assert.ok(firstPid, 'stub ACP did not start');
    assert.ok(alive(firstPid));
    let closed = false;
    for (let i = 0; i < 40; i++) { if (!alive(firstPid)) { closed = true; break; } await delay(100); }
    assert.ok(closed, 'idle ACP process was not closed');
    await api(server, '/api/chats/' + cid + '/options');
    for (let i = 0; i < 30 && readPids().length < 2; i++) await delay(100);
    const pids = readPids();
    assert.equal(pids.length, 2);
    assert.notEqual(pids[1], pids[0]);
    assert.ok(alive(pids[1]), 'ACP process did not restart');
  } finally {
    await server.stop();
    try { fs.rmSync(pidFile, { force: true }); } catch {}
  }
});

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch {} }
  return null;
}
const chromePath = findChrome();

test('UI features: auto language, code block, pin chat, favorites, sign out', { skip: !chromePath && 'Chrome/Chromium not found' }, async () => {
  const server = await startServer();
  const profile = path.join(server.base, 'chrome-profile');
  let proc, ws;
  try {
    const projectDir = path.join(server.base, 'features-project');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'note.txt'), 'one\ntwo\n');
    execSync('git init -q', { cwd: projectDir, stdio: 'ignore' });
    execSync('git -c user.email=t@t -c user.name=t add note.txt', { cwd: projectDir, stdio: 'ignore' });
    execSync('git -c user.email=t@t -c user.name=t commit -q -m init', { cwd: projectDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(projectDir, 'note.txt'), 'one\nTWO\nthree\n');
    const pj = await api(server, '/api/projects', { method: 'POST', body: JSON.stringify({ path: projectDir, name: 'Features Project' }) });
    const pid = pj.json.project.id;
    const first = (await api(server, '/api/chats', { method: 'POST', body: JSON.stringify({ projectId: pid, name: 'Older Chat', model: 'acme/stub-model' }) })).json.chat;
    await delay(30);
    const code = 'const answer = 42;\n// comment\nconsole.log("hello", answer);';
    const md = [
      'Code:',
      '',
      '```js',
      code,
      '```',
      '',
      '| Name | Value |',
      '| --- | ---: |',
      '| alpha | **1** |',
      '| beta | 2 |',
      '',
      '- [x] done task',
      '- [ ] open task',
      '- parent',
      '  - child',
      '    - grandchild',
      '',
      '```diff',
      '--- a.txt',
      '+++ a.txt',
      '-old',
      '+new',
      '```',
    ].join('\n') + '\n';
    const now = Date.now();
    const ev = [
      { ts: now - 3000, kind: 'user', text: 'Show code' },
      { ts: now - 2000, kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_start', turnNumber: 1 } } },
      { ts: now - 1900, kind: 'cmdc', payload: { type: 'event', event: { type: 'text_delta', delta: md } } },
      { ts: now - 1850, kind: 'cmdc', payload: { type: 'event', event: { type: 'tool_queued', toolCallId: 't1', toolName: 'read', input: { file_path: 'big.txt' }, diffs: [{ path: 'a.txt', oldText: 'line1\nold', newText: 'line1\nnew' }] } } },
      { ts: now - 1840, kind: 'cmdc', payload: { type: 'event', event: { type: 'tool_completed', toolCallId: 't1', toolName: 'read', result: [{ text: '\u001b[32m' + 'x'.repeat(9000) + '\u001b[0m' }] } } },
      { ts: now - 1800, kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_end', turnNumber: 1 } } },
      { ts: now - 1700, kind: 'cmdc', payload: { type: 'result', subtype: 'success', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0 }, durationMs: 50, finalText: md } },
    ];
    fs.appendFileSync(path.join(server.state, 'data', 'chats', first.id, 'events.ndjson'), ev.map(x => JSON.stringify(x)).join('\n') + '\n');

    const big = (await api(server, '/api/chats', { method: 'POST', body: JSON.stringify({ projectId: pid, name: 'Big Chat' }) })).json.chat;
    const bigEv = [];
    let bt = now - 60000;
    for (let i = 0; i < 120; i++) {
      bigEv.push({ ts: bt++, kind: 'user', text: 'question ' + i });
      bigEv.push({ ts: bt++, kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_start', turnNumber: i + 1 } } });
      bigEv.push({ ts: bt++, kind: 'cmdc', payload: { type: 'event', event: { type: 'text_delta', delta: 'answer ' + i } } });
      bigEv.push({ ts: bt++, kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_end', turnNumber: i + 1 } } });
      bigEv.push({ ts: bt++, kind: 'result', subtype: 'success', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 5, finalText: 'answer ' + i });
    }
    fs.appendFileSync(path.join(server.state, 'data', 'chats', big.id, 'events.ndjson'), bigEv.map(x => JSON.stringify(x)).join('\n') + '\n');

    const second = (await api(server, '/api/chats', { method: 'POST', body: JSON.stringify({ projectId: pid, name: 'Newer Chat' }) })).json.chat;

    const launched = await launchChromeWithCdp(chromePath, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check', '--window-size=1280,860'], profile);
    proc = launched.proc;
    ws = new WebSocket(launched.wsUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let id = 0; const pending = new Map(); const errors = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); }
      else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || 'exception');
      else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params })); });
    const evaluate = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result?.value; };
    const nav = async (wait = 3200) => { await send('Page.navigate', { url: server.url + '/' }); await delay(wait); };
    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(navigator,'language',{get:()=>'ru-RU'});Object.defineProperty(navigator,'languages',{get:()=>['ru-RU']});` });
    await nav();
    const autoLang = await evaluate(`({ lang: document.documentElement.lang, newChat: document.querySelector('#newChatBtn').textContent })`);
    assert.equal(autoLang.lang, 'ru');
    assert.match(autoLang.newChat, /Новый чат/);

    await evaluate(`localStorage.setItem('cmdc_web_token', ${JSON.stringify(server.token)}); localStorage.setItem('cmdc_lang', 'en'); localStorage.removeItem('cmdc_current_chat'); localStorage.removeItem('cmdc_host');`);
    await nav(3500);
    const order0 = await evaluate(`([...document.querySelectorAll('#chatList .chat-item')].map((x) => x.dataset.id))`);
    assert.equal(order0[0], second.id);
    await evaluate(`document.querySelector('#chatList .chat-item[data-id="${first.id}"] .ci-pin').click()`);
    await delay(250);
    const pinned = await evaluate(`({ order: [...document.querySelectorAll('#chatList .chat-item')].map((x) => x.dataset.id), ls: localStorage.getItem('cmdc_pinned_chats') })`);
    assert.equal(pinned.order[0], first.id);
    assert.ok(pinned.ls.includes('local:' + first.id));

    await evaluate(`document.querySelector('#chatList .chat-item[data-id="${first.id}"]').click()`);
    await delay(1700);
    const codeUi = await evaluate(`({ wraps: document.querySelectorAll('.code-wrap').length, langs: [...document.querySelectorAll('.code-wrap .code-lang')].map((x) => x.textContent), lang: document.querySelector('.code-wrap .code-lang')?.textContent, kw: document.querySelectorAll('.code-wrap .tok-kw').length, btn: document.querySelector('.code-wrap .code-copy')?.textContent })`);
    assert.equal(codeUi.wraps, 2);
    assert.deepEqual(codeUi.langs, ['js', 'diff']);
    assert.equal(codeUi.lang, 'js');
    assert.ok(codeUi.kw >= 1);
    assert.match(codeUi.btn, /Copy/);

    const mdUi = await evaluate(`({
      tableRows: document.querySelectorAll('#messages .md-table tbody tr').length,
      ths: [...document.querySelectorAll('#messages .md-table th')].map((x) => x.textContent),
      right: document.querySelector('#messages .md-table tbody tr').children[1].style.textAlign,
      tasks: [...document.querySelectorAll('#messages .md-task input')].map((x) => x.checked),
      nested: document.querySelectorAll('#messages .md li ul li ul li').length,
      diffAdds: document.querySelectorAll('#messages .code-wrap .dl.a').length,
      diffDels: document.querySelectorAll('#messages .code-wrap .dl.d').length,
      codeBtns: document.querySelectorAll('#messages .code-wrap .code-btn').length,
    })`);
    assert.equal(mdUi.tableRows, 2);
    assert.deepEqual(mdUi.ths, ['Name', 'Value']);
    assert.equal(mdUi.right, 'right');
    assert.deepEqual(mdUi.tasks, [true, false]);
    assert.equal(mdUi.nested, 1);
    assert.equal(mdUi.diffAdds, 1);
    assert.equal(mdUi.diffDels, 1);
    assert.equal(mdUi.codeBtns, 2);
    await evaluate(`document.querySelector('#messages .code-wrap [data-wrap-code]').click()`);
    await delay(150);
    const wrapUi = await evaluate(`({ wrapped: document.querySelectorAll('#messages .code-wrap.wrap').length, ls: localStorage.getItem('cmdc_codewrap') })`);
    assert.equal(wrapUi.wrapped, 2);
    assert.equal(wrapUi.ls, '1');
    await evaluate(`document.querySelector('#messages .code-wrap [data-wrap-code]').click()`);
    await delay(150);
    const wrapOff = await evaluate(`({ wrapped: document.querySelectorAll('#messages .code-wrap.wrap').length, ls: localStorage.getItem('cmdc_codewrap') })`);
    assert.equal(wrapOff.wrapped, 0);
    assert.equal(wrapOff.ls, '0');

    const clearInput = `document.querySelector('#input').value = ''; document.querySelector('#input').dispatchEvent(new Event('input', { bubbles: true }))`;
    await evaluate(`document.querySelector('#messages .msg.user [data-reply]').click()`);
    await delay(200);
    const replyUser = await evaluate(`({ val: document.querySelector('#input').value, active: document.activeElement?.id })`);
    assert.ok(replyUser.val.startsWith('> **User:** Show code\n\n'), JSON.stringify(replyUser.val));
    assert.equal(replyUser.active, 'input');
    await evaluate(clearInput);
    await evaluate(`document.querySelector('#messages .msg.assistant [data-reply]').click()`);
    await delay(200);
    const replyAgent = await evaluate(`({ val: document.querySelector('#input').value, caret: document.querySelector('#input').selectionStart, len: document.querySelector('#input').value.length })`);
    assert.ok(replyAgent.val.startsWith('> **Agent:** Code:'), JSON.stringify(replyAgent.val));
    assert.ok(replyAgent.val.includes('```js'));
    assert.equal(replyAgent.caret, replyAgent.len);
    await evaluate(clearInput);

    await evaluate(`document.querySelector('#messages .blk.tool .tool-head').click()`);
    await delay(300);
    const toolUi = await evaluate(`({ more: !!document.querySelector('#messages .more-btn'), len: [...document.querySelectorAll('#messages .tool-body pre')].pop()?.textContent.length || 0, ansi: [...document.querySelectorAll('#messages .tool-body pre')].pop()?.textContent.includes('\u001b') || false })`);
    assert.ok(toolUi.more, 'large tool output should be collapsed behind a button');
    assert.ok(toolUi.len <= 6010, 'large tool output should be truncated while collapsed, got ' + toolUi.len);
    assert.equal(toolUi.ansi, false, 'terminal ANSI codes must not be rendered');
    await evaluate(`document.querySelector('#messages .more-btn').click()`);
    await delay(300);
    const toolFull = await evaluate(`({ more: !!document.querySelector('#messages .more-btn'), len: [...document.querySelectorAll('#messages .tool-body pre')].pop()?.textContent.length || 0 })`);
    assert.ok(!toolFull.more);
    assert.equal(toolFull.len, 9000);

    const diffUi1 = await evaluate(`({ diffs: document.querySelectorAll('#messages .diff').length, lines: document.querySelectorAll('#messages .diff .diff-lines .dl').length, split: !!document.querySelector('#messages .diff [data-diff-split]'), pathBtn: !!document.querySelector('#messages .diff [data-copy-diff-path]'), copyBtn: !!document.querySelector('#messages .diff [data-copy-diff]') })`);
    assert.equal(diffUi1.diffs, 1);
    assert.ok(diffUi1.lines >= 3);
    assert.ok(diffUi1.split && diffUi1.pathBtn && diffUi1.copyBtn);
    await evaluate(`document.querySelector('#messages .diff [data-diff-split]').click()`);
    await delay(400);
    const diffUi2 = await evaluate(`({ sbs: document.querySelectorAll('#messages .diff-split .sbs-row').length, a: document.querySelectorAll('#messages .diff-split .sbs-cell.a').length, d: document.querySelectorAll('#messages .diff-split .sbs-cell.d').length })`);
    assert.ok(diffUi2.sbs >= 2);
    assert.equal(diffUi2.d, 1);
    assert.equal(diffUi2.a, 1);
    await evaluate(`document.querySelector('#messages .diff [data-diff-split]').click()`);
    await delay(400);

    await evaluate(`document.querySelector('#gitBtn').click()`);
    await delay(1400);
    await evaluate(`document.querySelector('#gitFiles .git-file')?.click()`);
    await delay(1400);
    const gitUi1 = await evaluate(`({ files: document.querySelectorAll('#gitFiles .git-file').length, add: document.querySelectorAll('#gitDiff .gdl.a').length, del: document.querySelectorAll('#gitDiff .gdl.d').length })`);
    assert.equal(gitUi1.files, 1);
    assert.equal(gitUi1.add, 2);
    assert.equal(gitUi1.del, 1);
    await evaluate(`document.querySelector('#gitDiff [data-git-split]').click()`);
    await delay(300);
    const gitUi2 = await evaluate(`({ rows: document.querySelectorAll('#gitDiff .git-split .sbs-row').length, a: document.querySelectorAll('#gitDiff .sbs-cell.a').length, d: document.querySelectorAll('#gitDiff .sbs-cell.d').length })`);
    assert.ok(gitUi2.rows >= 2);
    assert.equal(gitUi2.a, 2);
    assert.equal(gitUi2.d, 1);
    await evaluate(`document.querySelector('#gitClose').click()`);
    await delay(200);

    await evaluate(`document.querySelector('#chatList .chat-item[data-id="${big.id}"]').click()`);
    await delay(1600);
    const win1 = await evaluate(`({ msgs: document.querySelectorAll('#messages .stream .msg').length, earlier: document.querySelector('[data-load-earlier]')?.textContent || '', total: document.querySelectorAll('#messages .stream .msg').length })`);
    assert.equal(win1.msgs, 80, 'long chat should render only the latest window');
    assert.match(win1.earlier, /Show earlier \(160\)/);
    await evaluate(`document.querySelector('[data-load-earlier]').click()`);
    await delay(400);
    const win2 = await evaluate(`({ msgs: document.querySelectorAll('#messages .stream .msg').length, earlier: document.querySelector('[data-load-earlier]')?.textContent || '' })`);
    assert.equal(win2.msgs, 120, 'load earlier should add one page');
    assert.match(win2.earlier, /Show earlier \(120\)/);
    await evaluate(`while (document.querySelector('[data-load-earlier]')) document.querySelector('[data-load-earlier]').click();`);
    await delay(500);
    const win3 = await evaluate(`({ msgs: document.querySelectorAll('#messages .stream .msg').length, btn: !!document.querySelector('[data-load-earlier]') })`);
    assert.equal(win3.msgs, 240);
    assert.equal(win3.btn, false);

    await evaluate(`[...document.querySelectorAll('#messages .msg.assistant [data-mmsg]')].pop().click()`);
    await delay(250);
    const menuUi = await evaluate(`({ items: [...document.querySelectorAll('.msg-menu [data-mact]')].map((b) => b.dataset.mact) })`);
    for (const k of ['copy-text', 'again', 'fork', 'regen']) assert.ok(menuUi.items.includes(k), 'menu should include ' + k + ': ' + menuUi.items.join(','));
    await evaluate(`document.querySelector('.msg-menu [data-mact="fork"]').click()`);
    await delay(1800);
    const forkUi = await evaluate(`({ name: document.querySelector('#chatName')?.textContent || '', users: [...document.querySelectorAll('#messages .msg.user .bubble')].pop()?.textContent || '' })`);
    assert.match(forkUi.name, /\(fork\)$/);
    assert.equal(forkUi.users, 'question 119');
    await evaluate(`[...document.querySelectorAll('#messages .msg.user [data-mmsg]')].pop().click()`);
    await delay(250);
    await evaluate(`document.querySelector('.msg-menu [data-mact="edit"]').click()`);
    await delay(300);
    const editVal = await evaluate(`document.querySelector('#msgEditInput')?.value`);
    assert.equal(editVal, 'question 119');
    await evaluate(`document.querySelector('#msgEditInput').value = 'Edited big question'; document.querySelector('[data-edit-send]').click()`);
    await delay(2400);
    const editUi = await evaluate(`({ name: document.querySelector('#chatName')?.textContent || '', user: [...document.querySelectorAll('#messages .msg.user .bubble')].pop()?.textContent || '' })`);
    assert.match(editUi.name, /\(fork\)$/);
    assert.equal(editUi.user, 'Edited big question');

    await evaluate(`document.querySelector('#modelChip').click()`);
    await delay(1200);
    const favBefore = await evaluate(`({ hasStar: !!document.querySelector('#modelList .mitem[data-id="acme/stub-model"] .mfav') })`);
    assert.ok(favBefore.hasStar);
    await evaluate(`document.querySelector('#modelList .mitem[data-id="acme/stub-model"] .mfav').click()`);
    await delay(250);
    const favAfter = await evaluate(`({ ls: localStorage.getItem('cmdc_favorite_models'), pinnedHead: [...document.querySelectorAll('#modelList .mgroup.pinned')].map((x) => x.textContent) })`);
    assert.ok(favAfter.ls.includes('acme/stub-model'));
    assert.ok(favAfter.pinnedHead.includes('Favorites'));
    await evaluate(`document.querySelector('#modelCancel').click()`);

    await evaluate(`document.querySelector('#settingsBtn').click()`);
    await delay(900);
    const setUi = await evaluate(`({ tabs: document.querySelectorAll('#setTabs button').length, cards: document.querySelectorAll('#setBody .set-card').length, copy: document.querySelectorAll('#setBody [data-set-copy]').length, kv: document.querySelectorAll('#setBody .set-kv').length })`);
    assert.equal(setUi.tabs, 8);
    assert.equal(setUi.cards, 2);
    assert.ok(setUi.copy >= 2);
    assert.ok(setUi.kv >= 8);
    await evaluate(`document.querySelector('#setTabs [data-tab="mcp"]').click()`);
    await delay(900);
    const setMcp = await evaluate(`({ cards: document.querySelectorAll('#setBody .set-card').length, form: !!document.querySelector('#mfAdd'), rows: document.querySelectorAll('#setBody .mcp-row').length, del: document.querySelectorAll('#setBody [data-mcp-del]').length, stateOff: document.querySelectorAll('#setBody .mcp-state.off').length, detail: document.querySelector('#setBody .mcp-detail')?.textContent || '', raw: !!document.querySelector('#setBody details.set-raw'), stored: localStorage.getItem('cmdc_settings_tab') })`);
    assert.equal(setMcp.cards, 2);
    assert.ok(setMcp.form);
    assert.equal(setMcp.rows, 2);
    assert.equal(setMcp.del, 2);
    assert.equal(setMcp.stateOff, 1);
    assert.ok(setMcp.detail.includes('https://mcp.example.com/mcp'));
    assert.ok(setMcp.raw);
    assert.equal(setMcp.stored, 'mcp');
    await evaluate(`document.querySelector('#setTabs [data-tab="skills"]').click()`);
    await delay(800);
    const setSkills = await evaluate(`({ cards: document.querySelectorAll('#setBody .set-card').length, rows: document.querySelectorAll('#setBody .mcp-row').length, del: document.querySelectorAll('#setBody [data-skill-del]').length, install: !!document.querySelector('#skAdd') })`);
    assert.equal(setSkills.cards, 3);
    assert.equal(setSkills.rows, 4);
    assert.equal(setSkills.del, 2);
    assert.ok(setSkills.install);
    await evaluate(`document.querySelector('#setTabs [data-tab="mods"]').click()`);
    await delay(800);
    const setMods = await evaluate(`({ cards: document.querySelectorAll('#setBody .set-card').length, rows: document.querySelectorAll('#setBody .mcp-row').length, acts: document.querySelectorAll('#setBody [data-mod-act]').length, off: document.querySelectorAll('#setBody .mcp-state.off').length })`);
    assert.equal(setMods.cards, 2);
    assert.equal(setMods.rows, 3);
    assert.equal(setMods.acts, 4);
    assert.equal(setMods.off, 1);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await delay(200);
    assert.equal(await evaluate(`document.querySelector('#settingsModal').classList.contains('show')`), false);

    await evaluate(`document.querySelector('#logoutBtn').click()`);
    await delay(2800);
    const out = await evaluate(`({ token: localStorage.getItem('cmdc_web_token'), auth: document.querySelector('#authModal').classList.contains('show') })`);
    assert.equal(out.token, null);
    assert.ok(out.auth);
    const apiStatus = await evaluate(`fetch('/api/chats').then((r) => r.status)`);
    assert.equal(apiStatus, 401);
    assert.deepEqual(errors, [], 'browser console should be clean');
  } finally {
    try { ws && ws.close(); } catch {}
    try { proc && proc.kill(); } catch {}
    await delay(300);
    await server.stop();
  }
});

test('UI queue: messages queue while running, edit and send now', { skip: !chromePath && 'Chrome/Chromium not found' }, async () => {
  const server = await startServer({ env: { STUB_PROMPT_DELAY_MS: '1800' } });
  const profile = path.join(server.base, 'chrome-queue-profile');
  let proc, ws;
  try {
    const projectDir = path.join(server.base, 'queue-project');
    fs.mkdirSync(projectDir, { recursive: true });
    const pj = await api(server, '/api/projects', { method: 'POST', body: JSON.stringify({ path: projectDir, name: 'Queue Project' }) });
    const chat = (await api(server, '/api/chats', { method: 'POST', body: JSON.stringify({ projectId: pj.json.project.id, name: 'Queue Chat', model: 'acme/stub-model' }) })).json.chat;
    const launched = await launchChromeWithCdp(chromePath, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check', '--window-size=1280,860'], profile);
    proc = launched.proc;
    ws = new WebSocket(launched.wsUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let id = 0; const pending = new Map();
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); } };
    const send = (method, params = {}) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params })); });
    const evaluate = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result?.value; };
    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `try{localStorage.setItem('cmdc_web_token', ${JSON.stringify(server.token)});localStorage.setItem('cmdc_lang','en');}catch{}` });
    await send('Page.navigate', { url: server.url + '/' });
    await delay(3200);
    await evaluate(`document.querySelector('#chatList .chat-item[data-id="${chat.id}"]').click()`);
    await delay(1200);
    const typeAndSend = (text) => evaluate(`(() => { const i = document.querySelector('#input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#sendBtn').click(); })()`);
    await typeAndSend('first message');
    await delay(350);
    const busy = await evaluate(`({ stopVisible: !document.querySelector('#stopBtn').classList.contains('hidden'), sendDisabled: document.querySelector('#sendBtn').disabled, sendStop: document.querySelector('#sendBtn').classList.contains('stop') })`);
    assert.equal(busy.stopVisible, true, 'stop button should be visible while the agent works');
    assert.equal(busy.sendDisabled, false);
    assert.equal(busy.sendStop, false, 'send button should stay a send button');
    await typeAndSend('queued second');
    await delay(250);
    await evaluate(`(() => { const i = document.querySelector('#input'); i.value = 'queued third'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await delay(250);
    let q = await evaluate(`({ n: document.querySelectorAll('#queueRow .qitem').length, title: document.querySelector('#queueRow .q-title')?.textContent || '', texts: [...document.querySelectorAll('#queueRow .qitem .qt')].map((x) => x.textContent) })`);
    assert.equal(q.n, 2);
    assert.match(q.title, /Queued \(2\)/);
    assert.deepEqual(q.texts, ['queued second', 'queued third']);
    await evaluate(`document.querySelector('#queueRow [data-qedit="0"]').click()`);
    await delay(200);
    q = await evaluate(`({ n: document.querySelectorAll('#queueRow .qitem').length, input: document.querySelector('#input').value })`);
    assert.equal(q.n, 1);
    assert.equal(q.input, 'queued second');
    await evaluate(`(() => { const i = document.querySelector('#input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await evaluate(`document.querySelector('#queueRow [data-qnow="0"]').click()`);
    await delay(4500);
    const done = await evaluate(`({ queued: document.querySelectorAll('#queueRow .qitem').length, users: [...document.querySelectorAll('#messages .msg.user .bubble')].map((x) => x.textContent.trim()), stopHidden: document.querySelector('#stopBtn').classList.contains('hidden') })`);
    assert.equal(done.queued, 0);
    assert.deepEqual(done.users, ['first message', 'queued third']);
    assert.equal(done.stopHidden, true);
  } finally {
    try { ws && ws.close(); } catch {}
    try { proc && proc.kill(); } catch {}
    await delay(300);
    await server.stop();
  }
});

test('UI stream: open thinking block keeps its scroll while the reply streams', { skip: !chromePath && 'Chrome/Chromium not found' }, async () => {
  const server = await startServer({ env: { STUB_PROMPT_DELAY_MS: '6000', STUB_STREAM_THINK_MS: '5000' } });
  const profile = path.join(server.base, 'chrome-think-profile');
  let proc, ws;
  try {
    const projectDir = path.join(server.base, 'think-project');
    fs.mkdirSync(projectDir, { recursive: true });
    const pj = await api(server, '/api/projects', { method: 'POST', body: JSON.stringify({ path: projectDir, name: 'Think Project' }) });
    const chat = (await api(server, '/api/chats', { method: 'POST', body: JSON.stringify({ projectId: pj.json.project.id, name: 'Think Chat', model: 'acme/stub-model' }) })).json.chat;
    const launched = await launchChromeWithCdp(chromePath, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check', '--window-size=1280,860'], profile);
    proc = launched.proc;
    ws = new WebSocket(launched.wsUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let id = 0; const pending = new Map();
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); } };
    const send = (method, params = {}) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params })); });
    const evaluate = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result?.value; };
    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `try{localStorage.setItem('cmdc_web_token', ${JSON.stringify(server.token)});localStorage.setItem('cmdc_lang','en');}catch{}` });
    await send('Page.navigate', { url: server.url + '/' });
    await delay(3200);
    await evaluate(`document.querySelector('#chatList .chat-item[data-id="${chat.id}"]').click()`);
    await delay(1000);
    await evaluate(`(() => { const i = document.querySelector('#input'); i.value = 'stream thinking'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#sendBtn').click(); })()`);
    let sawSummary = false;
    for (let i = 0; i < 40 && !sawSummary; i++) {
      await delay(250);
      sawSummary = await evaluate(`!!document.querySelector('#messages .blk.think summary')`);
    }
    assert.equal(sawSummary, true, 'thinking block should appear while streaming');
    await evaluate(`document.querySelector('#messages .blk.think summary').click()`);
    await delay(250);
    let opened = 0;
    for (let i = 0; i < 40 && !opened; i++) {
      opened = await evaluate(`(() => { const b = document.querySelector('#messages .blk.think .think-body'); if (!b || b.scrollHeight < b.clientHeight + 160) return 0; b.scrollTop = 40; return b.scrollTop; })()`);
      if (!opened) await delay(200);
    }
    assert.ok(opened > 0, 'thinking block should become scrollable while streaming');
    const before = opened;
    await delay(2200);
    const after = await evaluate(`({ top: document.querySelector('#messages .blk.think .think-body')?.scrollTop ?? -1, len: document.querySelector('#messages .blk.think .think-body')?.textContent.length || 0, open: !!document.querySelector('#messages .blk.think details[open]') })`);
    assert.equal(after.open, true, 'thinking block stays open while streaming');
    assert.ok(after.len > 0, 'thinking text should be streaming in');
    assert.equal(after.top, before, 'scroll position inside the open thinking block should not jump while new text arrives');
  } finally {
    try { ws && ws.close(); } catch {}
    try { proc && proc.kill(); } catch {}
    await delay(300);
    await server.stop();
  }
});
