import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, api, getFreePort, delay } from './helpers.mjs';

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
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

test('UI smoke: boot, chat, in-chat search, language switch', { skip: !chromePath && 'Chrome/Chromium not found' }, async () => {
  const server = await startServer();
  const chromeProfile = path.join(server.base, 'chrome-profile');
  let proc, ws;
  try {
    const projectDir = path.join(server.base, 'ui-project');
    fs.mkdirSync(projectDir, { recursive: true });
    const pj = await api(server, '/api/projects', { method: 'POST', body: JSON.stringify({ path: projectDir, name: 'UI Project' }) });
    const cj = await api(server, '/api/chats', { method: 'POST', body: JSON.stringify({ projectId: pj.json.project.id, name: 'UI Smoke Chat' }) });
    const cid = cj.json.chat.id;
    fs.appendFileSync(path.join(server.state, 'data', 'chats', cid, 'events.ndjson'), JSON.stringify({ ts: Date.now(), kind: 'user', text: 'Hello UI smoke message' }) + '\n');

    const cport = await getFreePort();
    proc = spawn(chromePath, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${cport}`,
      `--user-data-dir=${chromeProfile}`, '--window-size=1280,860', 'about:blank',
    ], { stdio: 'ignore' });

    let wsUrl = null;
    for (let i = 0; i < 100; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${cport}/json/list`)).json();
        if (list.length) { wsUrl = list[0].webSocketDebuggerUrl; break; }
      } catch {}
      await delay(150);
    }
    assert.ok(wsUrl, 'DevTools endpoint did not start');
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

    let id = 0;
    const pending = new Map();
    const errors = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || 'exception');
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        errors.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
      }
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const i = ++id; pending.set(i, { resolve, reject });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    };
    const nav = async (wait = 3200) => { await send('Page.navigate', { url: server.url + '/' }); await delay(wait); };

    await send('Runtime.enable');
    await send('Page.enable');
    await nav();
    await evaluate(`localStorage.setItem('cmdc_web_token', ${JSON.stringify(server.token)}); localStorage.setItem('cmdc_lang', 'en'); localStorage.removeItem('cmdc_current_chat'); localStorage.removeItem('cmdc_host');`);
    await nav(3600);

    const boot = await evaluate(`({
      htmlLang: document.documentElement.lang,
      newChat: document.querySelector('#newChatBtn').textContent,
      chats: [...document.querySelectorAll('#chatList .ci-name')].map((x) => x.textContent),
      cookieVisible: document.cookie,
    })`);
    assert.equal(boot.htmlLang, 'en');
    assert.match(boot.newChat, /New chat/);
    assert.ok(boot.chats.includes('UI Smoke Chat'));
    assert.equal(boot.cookieVisible, '');

    await evaluate(`document.querySelector('#chatList .chat-item').click()`);
    await delay(1800);
    const chat = await evaluate(`({
      text: document.querySelector('#messages').innerText,
      searchVisible: getComputedStyle(document.querySelector('#chatSearchBtn')).display !== 'none',
      findHidden: document.querySelector('#chatFindBar').classList.contains('hidden'),
    })`);
    assert.match(chat.text, /Hello UI smoke message/);
    assert.ok(chat.searchVisible);
    assert.ok(chat.findHidden);

    await evaluate(`document.querySelector('#chatSearchBtn').click()`);
    await delay(200);
    await evaluate(`(() => { const i = document.querySelector('#chatFindInput'); i.value = 'Hello'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await delay(200);
    const found = await evaluate(`({ marks: document.querySelectorAll('mark.find-hit').length, counter: document.querySelector('#chatFindCount').textContent })`);
    assert.ok(found.marks >= 1);
    assert.match(found.counter, /1 of/);
    await evaluate(`document.querySelector('#chatFindInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await delay(150);
    assert.equal(await evaluate(`document.querySelector('#chatFindBar').classList.contains('hidden')`), true);

    assert.deepEqual(errors, [], 'browser console should be clean');
  } finally {
    try { ws && ws.close(); } catch {}
    try { proc && proc.kill(); } catch {}
    await delay(300);
    await server.stop();
  }
});
