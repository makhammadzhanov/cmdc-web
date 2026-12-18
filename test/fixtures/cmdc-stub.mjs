// Minimal Command Code stub for tests: CLI `--list-models` and ACP JSON-RPC.
import fs from 'node:fs';

if (process.env.STUB_ACP_PID_FILE) {
  try { fs.appendFileSync(process.env.STUB_ACP_PID_FILE, process.pid + '\n'); } catch {}
}
if (process.argv.includes('--list-models')) {
  console.log('Available models  ·  1 models');
  console.log('');
  console.log('Open Source');
  console.log('');
  console.log('acme/stub-model   Stub model for tests');
  process.exit(0);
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
