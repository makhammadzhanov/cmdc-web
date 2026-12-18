// Minimal Command Code stub for tests: CLI `--list-models` and ACP JSON-RPC.
import fs from 'node:fs';

if (process.env.STUB_ACP_PID_FILE) {
  try { fs.appendFileSync(process.env.STUB_ACP_PID_FILE, process.pid + '\n'); } catch {}
}
if (process.env.STUB_CLI_LOG && !process.argv.includes('acp')) {
  try { fs.appendFileSync(process.env.STUB_CLI_LOG, process.argv.slice(2).join(' ') + '\n'); } catch {}
}
if (process.argv.includes('status')) {
  console.log('- Checking authentication status...\n√ Authentication verified\n√ Authenticated as stubuser\n  Provider: Stub\n  Plan: TEST');
  process.exit(0);
}
if (process.argv.includes('--list-models')) {
  console.log('Available models  ·  1 models');
  console.log('');
  console.log('Open Source');
  console.log('');
  console.log('acme/stub-model   Stub model for tests');
  process.exit(0);
}
const mcpIdx = process.argv.indexOf('mcp');
if (mcpIdx >= 0) {
  const sub = process.argv[mcpIdx + 1] || '';
  const name = process.argv[mcpIdx + 2] || '';
  if (sub === 'list') {
    console.log('\nMCP Servers\n\n  NAME   TYPE   SCOPE    AUTH  STATUS\n  alpha  http   user     ×     enabled\n  beta   stdio  local    -     disabled\n\nTotal: 2 servers\n');
    process.exit(0);
  }
  if (sub === 'get') {
    if (name === 'beta') console.log('\nMCP Server: beta\n\n  Scope:     local\n  Transport: stdio\n  Status:    disabled\n  Command:   npx -y beta-mcp\n');
    else console.log('\nMCP Server: ' + name + '\n\n  Scope:     user\n  Transport: http\n  Status:    enabled\n  URL:       https://mcp.example.com/mcp\n');
    process.exit(0);
  }
  if (sub === 'remove' || sub === 'add') { console.log('ok'); process.exit(0); }
}

let buf = '';
let modelSettlingLeft = Number(process.env.STUB_MODEL_SETTLING || 0);
function send(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
process.stdin.setEncoding('utf8');
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === undefined) continue;
    const m = msg.method;
    if (m === 'initialize') send(msg.id, { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'stub', version: '1.0.0' } });
    else if (m === 'session/new') send(msg.id, { sessionId: 'stub-' + process.pid + '-' + Date.now(), modes: { currentModeId: 'default', availableModes: [] }, configOptions: [] });
    else if (m === 'session/resume') send(msg.id, { modes: { currentModeId: 'default', availableModes: [] }, configOptions: [] });
    else if (m === 'session/load') send(msg.id, {});
    else if (m === 'session/set_mode') send(msg.id, { configOptions: [] });
    else if (m === 'session/set_config_option') {
      if (msg.params && msg.params.configId === 'model' && modelSettlingLeft > 0) {
        modelSettlingLeft--;
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'A model switch is settling for this session; try again in a moment' } }) + '\n');
      } else send(msg.id, { configOptions: [] });
    }
    else if (m === 'session/prompt') send(msg.id, { stopReason: 'end_turn' });
    else if (m === 'session/cancel') send(msg.id, {});
    else if (m === 'session/list') send(msg.id, { sessions: [] });
    else send(msg.id, {});
  }
});
