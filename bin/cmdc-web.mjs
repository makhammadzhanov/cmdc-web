#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
let pkg = { version: '0.0.0', name: 'cmdc-web' };
try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch {}

if (args.includes('--version') || args.includes('-v')) {
  console.log(pkg.version);
  process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
  console.log(`cmdc-web ${pkg.version} — web UI for Command Code (cmdc)

Usage:
  cmdc-web                    start the server (default port 8787)
  cmdc-web --open             start and open the web UI in the browser
  cmdc-web --no-update-check  skip the npm update check on startup
  cmdc-web --help             show this help
  cmdc-web --version          print version

Environment variables / ~/.cmdc-web/.env:
  CMDC_WEB_TOKEN   web UI login token (generated automatically if missing)
  PORT             port (default 8787)
  HOST             listen address (default 0.0.0.0)
  CMDC_WEB_HOME    state directory (default ~/.cmdc-web)
  CMDC_ENTRY       path to command-code/dist/index.mjs if auto-detection fails

Data (chats, projects, settings) is stored in ~/.cmdc-web/data.
Requires command-code installed and logged in (npm i -g command-code; cmdc login).`);
  process.exit(0);
}

await import('../server.mjs');
