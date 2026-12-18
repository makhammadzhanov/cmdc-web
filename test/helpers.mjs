import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export async function launchChromeWithCdp(chromePath, baseArgs, profileDir) {
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const cport = await getFreePort();
    const args = [
      ...baseArgs,
      '--disable-background-networking', '--disable-extensions', '--disable-sync', '--mute-audio',
      `--remote-debugging-port=${cport}`,
      `--user-data-dir=${profileDir}-${attempt}`,
      'about:blank',
    ];
    const proc = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    try { proc.stderr && proc.stderr.on('data', (d) => { err += d; }); } catch {}
    let wsUrl = null;
    for (let i = 0; i < 120; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${cport}/json/list`)).json();
        if (list.length && list[0].webSocketDebuggerUrl) { wsUrl = list[0].webSocketDebuggerUrl; break; }
      } catch {}
      if (proc.exitCode !== null) break;
      await delay(150);
    }
    if (wsUrl) return { proc, wsUrl, cport };
    lastErr = 'attempt ' + attempt + ' exit=' + proc.exitCode + ' stderr=' + err.slice(-400);
    try { proc.kill(); } catch {}
    await delay(500);
  }
  throw new Error('DevTools endpoint did not start: ' + lastErr);
}

export async function startServer(opts = {}) {
  const token = opts.token || 'test-token';
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdc-web-test-'));
  const state = path.join(base, 'state');
  fs.mkdirSync(state, { recursive: true });
  const port = await getFreePort();
  const stub = path.join(ROOT, 'test', 'fixtures', 'cmdc-stub.mjs');
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      CMDC_WEB_TOKEN: token,
      CMDC_WEB_HOME: state,
      CMDC_ENTRY: stub,
      CMDC_ACP_IDLE_MS: '60000',
      CMDC_WEB_NO_UPDATE_CHECK: '1',
      CMDC_WEB_NO_WARM: '1',
      ...(opts.env || {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const url = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(url + '/');
      if (r.status === 200) { up = true; break; }
    } catch {}
    if (proc.exitCode !== null) break;
    await delay(150);
  }
  if (!up) {
    try { proc.kill(); } catch {}
    throw new Error('test server did not start:\n' + log);
  }
  return {
    port, token, base, state, proc, url, log: () => log,
    async stop() {
      try { proc.kill(); } catch {}
      await delay(300);
      try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
    },
  };
}

export async function api(server, pathname, options = {}, withAuth = true) {
  const headers = { ...(options.headers || {}) };
  if (withAuth) headers['X-Auth-Token'] = server.token;
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(server.url + pathname, { ...options, headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { res, text, json };
}
