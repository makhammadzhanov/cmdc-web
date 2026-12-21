import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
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

test('host proxy: streaming is not aborted by the header timeout', async () => {
  const srv = await startServer({ env: { CMDC_PROXY_HEADER_TIMEOUT_MS: '400' } });
  let upstream;
  try {
    // A slow upstream: headers arrive at once, the body keeps streaming past the timeout.
    upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
      res.write('{"n":1}\n');
      let i = 2;
      const timer = setInterval(() => {
        if (i > 6) { clearInterval(timer); res.end(); return; }
        res.write(JSON.stringify({ n: i++ }) + '\n');
      }, 150);
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const port = upstream.address().port;
    const hostsFile = path.join(srv.state, 'data', 'hosts.json');
    fs.mkdirSync(path.dirname(hostsFile), { recursive: true });
    fs.writeFileSync(hostsFile, JSON.stringify([{ id: 'h-stream', name: 'Stream', url: 'http://127.0.0.1:' + port, token: 't' }]));
    const r = await fetch(srv.url + '/api/h/h-stream/chats', { headers: { 'X-Auth-Token': srv.token } });
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.equal(text.trim().split('\n').length, 6, 'the whole streamed body should arrive: ' + text);
    assert.match(text.trim().split('\n').pop(), /"n":6/);
    assert.ok(!/uncaught|TimeoutError/.test(srv.log()), 'no uncaught timeout errors in the server log: ' + srv.log());
  } finally {
    try { upstream && upstream.close(); } catch {}
    await srv.stop();
  }
});

test('fork and regenerate rewrite chat events and transcripts', async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdc-web-home-'));
  const projectDir = path.join(fakeHome, 'proj');
  fs.mkdirSync(projectDir, { recursive: true });
  const sessDir = path.join(fakeHome, '.commandcode', 'projects', 'proj');
  fs.mkdirSync(sessDir, { recursive: true });
  const sid = 'orig-session-1';
  const tp = path.join(sessDir, sid + '.jsonl');
  const header = { type: 'session', version: 3, id: sid, timestamp: new Date().toISOString(), cwd: projectDir };
  const msg = (id, parentId, role, text) => ({ type: 'message', id, parentId, timestamp: new Date().toISOString(), message: { role, content: [{ type: 'text', text }], meta: { messageId: 'old-' + id } } });
  const transcript = [
    header,
    { type: 'effort_change', id: 'e0', parentId: null, timestamp: new Date().toISOString(), effort: 'max' },
    msg('a1', 'e0', 'user', 'q1'),
    msg('a2', 'a1', 'assistant', 'r1'),
    { type: 'effort_change', id: 'e3', parentId: 'a2', timestamp: new Date().toISOString(), effort: 'max' },
    msg('a3', 'e3', 'user', 'q2'),
    msg('a4', 'a3', 'assistant', 'r2'),
  ];
  fs.writeFileSync(tp, transcript.map((x) => JSON.stringify(x)).join('\n') + '\n');
  fs.writeFileSync(path.join(sessDir, sid + '.meta.json'), JSON.stringify({ title: 'orig', model: 'acme/stub-model' }));

  const srv = await startServer({ env: { USERPROFILE: fakeHome, HOME: fakeHome } });
  try {
    const pj = await api(srv, '/api/projects', { method: 'POST', body: JSON.stringify({ path: projectDir, name: 'Proj' }) });
    const chat = (await api(srv, '/api/chats', { method: 'POST', body: JSON.stringify({ projectId: pj.json.project.id, name: 'Source Chat', model: 'acme/stub-model' }) })).json.chat;
    const metaFile = path.join(srv.state, 'data', 'chats', chat.id, 'meta.json');
    const rawMeta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    rawMeta.acpSessionId = sid; rawMeta.sessionId = sid; rawMeta.syncLine = 7;
    fs.writeFileSync(metaFile, JSON.stringify(rawMeta, null, 2));
    const now = Date.now();
    const turn = (k, q, a) => [
      { ts: now - 9000 + k * 1000, kind: 'user', text: q },
      { ts: now - 8900 + k * 1000, kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_start', turnNumber: k } } },
      { ts: now - 8800 + k * 1000, kind: 'cmdc', payload: { type: 'event', event: { type: 'text_delta', delta: a } } },
      { ts: now - 8700 + k * 1000, kind: 'cmdc', payload: { type: 'event', event: { type: 'turn_end', turnNumber: k } } },
      { ts: now - 8600 + k * 1000, kind: 'cmdc', payload: { type: 'result', subtype: 'success', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 5, finalText: a } },
    ];
    fs.writeFileSync(path.join(srv.state, 'data', 'chats', chat.id, 'events.ndjson'), [...turn(1, 'q1', 'r1'), ...turn(2, 'q2', 'r2')].map((r) => JSON.stringify(r)).join('\n') + '\n');

    // fork keeps the first user turn and clones the transcript prefix
    let r = await api(srv, '/api/chats/' + chat.id + '/fork', { method: 'POST', body: JSON.stringify({ userCount: 1 }) });
    assert.equal(r.res.status, 200);
    const forked = r.json.chat;
    assert.equal(forked.acpSessionId, forked.id);
    assert.equal(forked.forkOf, chat.id);
    assert.match(forked.name, /\(fork\)$/);
    const forkEvents = fs.readFileSync(path.join(srv.state, 'data', 'chats', forked.id, 'events.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(forkEvents.filter((x) => x.kind === 'user').map((x) => x.text).join(','), 'q1');
    assert.ok(!forkEvents.some((x) => x.kind === 'cmdc' && x.payload && x.payload.type === 'result' && x.payload.finalText === 'r2'));
    const ftp = path.join(sessDir, forked.id + '.jsonl');
    assert.ok(fs.existsSync(ftp), 'fork transcript should exist');
    const forkLines = fs.readFileSync(ftp, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(forkLines.length, 5);
    assert.equal(forkLines[0].id, forked.id);
    assert.equal(forkLines[1].type, 'effort_change');
    assert.notEqual(forkLines[1].id, 'e0');
    assert.equal(forkLines[2].message.content[0].text, 'q1');
    assert.equal(forkLines[3].message.content[0].text, 'r1');
    assert.notEqual(forkLines[2].id, 'a1');
    assert.equal(forkLines[2].parentId, forkLines[1].id);
    assert.equal(forkLines[3].parentId, forkLines[2].id);
    assert.equal(forkLines[4].type, 'effort_change');
    assert.equal(forkLines[4].parentId, forkLines[3].id);
    assert.equal(forkLines[0].cwd, projectDir);
    const forkMeta = JSON.parse(fs.readFileSync(path.join(sessDir, forked.id + '.meta.json'), 'utf8'));
    assert.equal(forkMeta.parentSessionId, sid);

    // regenerate strips the last turn from transcript and events, then re-prompts
    r = await api(srv, '/api/chats/' + chat.id + '/regenerate', { method: 'POST', body: '{}' });
    assert.equal(r.res.status, 200);
    const stream = r.text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    assert.ok(stream.some((x) => x.kind === 'cmdc' && x.payload && x.payload.type === 'result'));
    const trimmed = fs.readFileSync(tp, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(trimmed.length, 5, 'transcript should keep only the first turn');
    assert.equal(trimmed[3].message.content[0].text, 'r1');
    const after = await api(srv, '/api/chats/' + chat.id + '?since=0');
    const deltas = after.json.records.filter((x) => x.kind === 'cmdc' && x.payload && x.payload.type === 'event' && x.payload.event.type === 'text_delta');
    assert.deepEqual(deltas.map((x) => x.payload.event.delta), ['r1']);
    assert.deepEqual(after.json.records.filter((x) => x.kind === 'user').map((x) => x.text), ['q1', 'q2']);
  } finally {
    await srv.stop();
    try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch {}
  }
});

test('settings mcp list is parsed into servers with details', async () => {
  const listOnly = await api(server, '/api/settings/mcp');
  assert.equal(listOnly.res.status, 200);
  assert.equal(listOnly.json.servers.length, 2);
  assert.equal(listOnly.json.servers[0].name, 'alpha');
  assert.equal(listOnly.json.servers[0].url, undefined);
  const r = await api(server, '/api/settings/mcp?details=1');
  assert.equal(r.res.status, 200);
  assert.equal(r.json.servers.length, 2);
  const [a, b] = r.json.servers;
  assert.deepEqual({ name: a.name, transport: a.transport, scope: a.scope, status: a.status, url: a.url }, { name: 'alpha', transport: 'http', scope: 'user', status: 'enabled', url: 'https://mcp.example.com/mcp' });
  assert.deepEqual({ name: b.name, transport: b.transport, scope: b.scope, status: b.status, command: b.command }, { name: 'beta', transport: 'stdio', scope: 'local', status: 'disabled', command: 'npx -y beta-mcp' });
  const rm = await api(server, '/api/settings/mcp', { method: 'POST', body: JSON.stringify({ action: 'remove', name: 'alpha', scope: 'user' }) });
  assert.equal(rm.res.status, 200);
  assert.equal(rm.json.ok, true);
});

test('settings overview is structured from status and local system info', async () => {
  const r = await api(server, '/api/settings/overview');
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.json.account, { authenticated: true, username: 'stubuser', provider: 'Stub', plan: 'TEST' });
  assert.ok(Array.isArray(r.json.system));
  assert.ok(r.json.system.some((x) => x.k === 'Node' && x.v === process.version));
  assert.ok(r.json.system.some((x) => x.k === 'Platform' && x.v.includes(process.arch)));
  assert.ok(r.json.info.includes('Node: ' + process.version));
  assert.equal(r.json.whoami, '');
});

test('settings cli queries are cached and invalidated', async () => {
  const logFile = path.join(os.tmpdir(), 'cmdc-web-cli-' + process.pid + '-' + Date.now() + '.log');
  const s = await startServer({ env: { STUB_CLI_LOG: logFile } });
  const count = (re) => { try { return fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => re.test(l)).length; } catch { return 0; } };
  try {
    const a = await api(s, '/api/settings/skills');
    assert.equal(a.res.status, 200);
    await api(s, '/api/settings/skills');
    assert.equal(count(/\bskills list\b/), 1, 'second call should hit the cache');
    const rm = await api(s, '/api/settings/skills', { method: 'POST', body: JSON.stringify({ action: 'remove', name: 'nope', global: true }) });
    assert.equal(rm.res.status, 200);
    await api(s, '/api/settings/skills');
    assert.equal(count(/\bskills list\b/), 2, 'mutation should invalidate the cache');
    await api(s, '/api/settings/overview');
    await api(s, '/api/settings/overview');
    assert.equal(count(/\bstatus\b/), 1, 'overview status should be cached');
    await api(s, '/api/settings/mcp?details=1');
    await api(s, '/api/settings/mcp?details=1');
    assert.equal(count(/\bmcp list\b/), 1, 'mcp list should be cached');
    assert.equal(count(/\bmcp get alpha\b/), 1, 'mcp get details should be cached');
    const ov = await api(s, '/api/settings/overview');
    assert.equal(ov.json.account.username, 'stubuser');
  } finally {
    await s.stop();
    try { fs.rmSync(logFile, { force: true }); } catch {}
  }
});

test('settings skills, mods, cloud and taste are parsed', async () => {
  const sk = await api(server, '/api/settings/skills');
  assert.equal(sk.res.status, 200);
  assert.deepEqual(sk.json.installed.map((x) => [x.name, x.scope, x.description]), [['proj-skill', 'project', 'Project skill desc'], ['glob-skill', 'global', 'Global skill desc']]);
  assert.deepEqual(sk.json.bundled.map((x) => x.name), ['alpha-skill', 'beta-skill']);
  const md = await api(server, '/api/settings/mods');
  assert.deepEqual(md.json.mods.map((x) => [x.name, x.scope, x.disabled]), [['todo-mod', 'user', true], ['fmt-mod', 'project', false], ['core', 'builtin', false]]);
  const cl = await api(server, '/api/settings/cloud');
  assert.deepEqual(cl.json.sessions, [{ id: 'sess-1234', status: 'running', age: '2h', repo: 'owner/repo' }]);
  const ts = await api(server, '/api/settings/taste');
  assert.equal(ts.json.packages.length, 2);
  assert.deepEqual(ts.json.packages[0], { name: 'backend', isPublic: true, learnings: 3, updated: 'updated 2h ago' });
  assert.equal(ts.json.packages[1].learnings, 1);
});

test('http: security headers, gzip compression, etag and version endpoint', async () => {
  const rawGet = (urlPath, headers = {}) => new Promise((resolve, reject) => {
    const u = new URL(server.url + urlPath);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
  const html = await rawGet('/', { 'Accept-Encoding': 'gzip' });
  assert.equal(html.status, 200);
  assert.equal(html.headers['x-content-type-options'], 'nosniff');
  assert.equal(html.headers['referrer-policy'], 'no-referrer');
  assert.equal(html.headers['x-frame-options'], 'DENY');
  assert.match(html.headers['content-security-policy'] || '', /default-src 'self'/);
  assert.match(html.headers['content-security-policy'] || '', /frame-ancestors 'none'/);
  assert.equal(html.headers['content-encoding'], 'gzip');
  assert.match(html.headers['vary'] || '', /Accept-Encoding/);
  assert.match(zlib.gunzipSync(html.body).toString('utf8'), /app\.js/);
  const etag = html.headers.etag;
  assert.ok(etag);
  const cached = await rawGet('/', { 'If-None-Match': etag });
  assert.equal(cached.status, 304);
  assert.equal(cached.body.length, 0);

  const css = await rawGet('/styles.css', { 'Accept-Encoding': 'gzip' });
  assert.equal(css.headers['content-encoding'], 'gzip');
  assert.ok(zlib.gunzipSync(css.body).toString('utf8').length > 1000);

  const sw = await rawGet('/sw.js');
  assert.equal(sw.status, 200);
  const swText = sw.body.toString('utf8');
  assert.ok(!swText.includes('__CMDC_VERSION__'), 'sw.js version placeholder should be replaced');
  assert.ok(swText.includes('cmdc-web-'));

  const apiVer = await rawGet('/api/version', { 'X-Auth-Token': server.token });
  assert.equal(apiVer.status, 200);
  assert.match(apiVer.headers['content-security-policy'] || '', /default-src 'self'/);
  const verJson = JSON.parse(apiVer.body.toString('utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8'));
  assert.equal(verJson.version, pkg.version);
  assert.equal(verJson.latest, null);
});

test('send retries a settling model switch and serializes session setup', async () => {
  const s = await startServer({ env: { STUB_MODEL_SETTLING: '2' } });
  try {
    const projectDir = path.join(s.base, 'settle-project');
    fs.mkdirSync(projectDir, { recursive: true });
    const pj = await api(s, '/api/projects', { method: 'POST', body: JSON.stringify({ path: projectDir, name: 'Settle' }) });
    const chat = (await api(s, '/api/chats', { method: 'POST', body: JSON.stringify({ projectId: pj.json.project.id, name: 'Settle Chat', model: 'acme/stub-model', effort: 'high' }) })).json.chat;
    const [optRes, sendRes] = await Promise.all([
      api(s, '/api/chats/' + chat.id + '/options'),
      api(s, '/api/chats/' + chat.id + '/send', { method: 'POST', body: JSON.stringify({ text: 'hello settle' }) }),
    ]);
    assert.equal(optRes.res.status, 200);
    assert.equal(optRes.json.error, undefined);
    assert.equal(sendRes.res.status, 200);
    const records = sendRes.text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    assert.ok(records.some((r) => r.kind === 'cmdc' && r.payload && r.payload.type === 'result' && r.payload.subtype === 'success'));
    assert.ok(!records.some((r) => r.kind === 'error' && /settling/i.test(r.message || '')), 'no settling warnings expected');
    const got = await api(s, '/api/chats/' + chat.id + '?since=0');
    assert.equal(got.json.records.filter((r) => r.kind === 'error').length, 0);
  } finally { await s.stop(); }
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
      const ver = await api(s, '/api/version');
      assert.equal(ver.res.status, 200);
      assert.equal(ver.json.latest, '99.0.0');
      assert.equal(ver.json.version, JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8')).version);
    } finally { await s.stop(); }
  } finally { await new Promise((resolve) => fake.close(resolve)); }
});
