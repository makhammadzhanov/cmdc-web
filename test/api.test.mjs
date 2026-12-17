import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startServer, api, delay } from './helpers.mjs';

let server;
before(async () => { server = await startServer(); });
after(async () => { if (server) await server.stop(); });

test('static files are served and API requires auth', async () => {
  const page = await fetch(server.url + '/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /styles\.css/);
  assert.match(html, /app\.js/);
  for (const p of ['/styles.css', '/app.js', '/locales/en.js', '/locales/ru.js', '/manifest.webmanifest']) {
    const r = await fetch(server.url + p);
    assert.equal(r.status, 200, p);
  }
  assert.equal((await fetch(server.url + '/api/chats')).status, 401);
  assert.equal((await fetch(server.url + '/api/chats?token=' + server.token)).status, 401);
});

test('header token auth, session cookie and logout', async () => {
  const first = await api(server, '/api/chats');
  assert.equal(first.res.status, 200);
  const sc = first.res.headers.get('set-cookie') || '';
  assert.match(sc, /^cmdc_web_session=/);
  assert.match(sc, /HttpOnly/);
  assert.match(sc, /SameSite=Lax/);
  const cookie = sc.split(';')[0];
  const cookieAuth = await fetch(server.url + '/api/chats', { headers: { Cookie: cookie } });
  assert.equal(cookieAuth.status, 200);
  const logout = await fetch(server.url + '/api/logout', { method: 'POST' });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie') || '', /Max-Age=0/);
  const badCookie = await fetch(server.url + '/api/chats', { headers: { Cookie: 'cmdc_web_session=wrong' } });
  assert.equal(badCookie.status, 401);
});

test('projects and chats lifecycle', async () => {
  const projectDir = path.join(server.base, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  const pj = await api(server, '/api/projects', { method: 'POST', body: JSON.stringify({ path: projectDir, name: 'Test Project' }) });
  assert.equal(pj.res.status, 200);
  const pid = pj.json.project.id;

  const cj = await api(server, '/api/chats', { method: 'POST', body: JSON.stringify({ projectId: pid, name: 'Test Chat', model: 'acme/stub-model', permissionMode: 'default' }) });
  assert.equal(cj.res.status, 200);
  const cid = cj.json.chat.id;
  assert.equal(cj.json.chat.projectId, pid);
  assert.equal(cj.json.chat.name, 'Test Chat');

  const list = await api(server, '/api/chats');
  assert.equal(list.res.status, 200);
  assert.ok(list.json.chats.some((c) => c.id === cid && c.name === 'Test Chat'));

  const patched = await api(server, '/api/chats/' + cid, { method: 'PATCH', body: JSON.stringify({ name: 'Renamed Chat' }) });
  assert.equal(patched.res.status, 200);
  assert.equal(patched.json.chat.name, 'Renamed Chat');

  // Appending a user record is visible via chat GET.
  fs.appendFileSync(path.join(server.state, 'data', 'chats', cid, 'events.ndjson'), JSON.stringify({ ts: Date.now(), kind: 'user', text: 'hello api' }) + '\n');
  const got = await api(server, '/api/chats/' + cid + '?since=0');
  assert.equal(got.res.status, 200);
  assert.equal(got.json.records.filter((r) => r.kind === 'user').pop().text, 'hello api');

  const opts = await api(server, '/api/chats/' + cid + '/options');
  assert.equal(opts.res.status, 200);

  const models = await api(server, '/api/models');
  assert.equal(models.res.status, 200);
  assert.ok(models.json.models.some((m) => m.id === 'acme/stub-model'));

  const del = await api(server, '/api/chats/' + cid, { method: 'DELETE' });
  assert.equal(del.res.status, 200);
  const afterDel = await api(server, '/api/chats/' + cid);
  assert.equal(afterDel.res.status, 404);
});

test('hosts and search endpoints respond', async () => {
  const hosts = await api(server, '/api/hosts');
  assert.equal(hosts.res.status, 200);
  assert.ok(hosts.json.hosts.some((h) => h.id === 'local' && h.reachable));
  const search = await api(server, '/api/search?q=hello');
  assert.equal(search.res.status, 200);
  assert.ok(Array.isArray(search.json.results));
});

test('startup: CLI flags in help and npm update check notice', async () => {
  const cwd = path.resolve(import.meta.dirname, '..');
  const help = spawnSync(process.execPath, ['bin/cmdc-web.mjs', '--help'], { cwd, encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--open/);
  assert.match(help.stdout, /--no-update-check/);

  const fake = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: '99.0.0' }));
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const fakeUrl = 'http://127.0.0.1:' + fake.address().port + '/latest';
  try {
    const s = await startServer({ env: { CMDC_WEB_UPDATE_URL: fakeUrl, CMDC_WEB_NO_UPDATE_CHECK: '0' } });
    try {
      let log = '';
      for (let i = 0; i < 40; i++) { log = s.log(); if (log.includes('Update available')) break; await delay(100); }
      assert.match(log, /Update available: cmdc-web \d+\.\d+\.\d+ -> 99\.0\.0/);
      assert.match(log, /npm install -g cmdc-web@latest/);
    } finally { await s.stop(); }
  } finally { await new Promise((resolve) => fake.close(resolve)); }
});
