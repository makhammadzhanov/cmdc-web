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
