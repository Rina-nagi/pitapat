// live-usage.js — the "how much did we use" live check against an isolated backend:
// a fake pi answers two turns with usage on every message_end (one of them after a
// backend restart, proving the rows persist), and the read-only door sums them by
// agent, model, and day. Prints everything for the delivery note.
// Not part of `npm test` (the suite only runs test/*.test.js).
//
//   env -i HOME=$(mktemp -d) PATH="$PATH" TMPDIR="$TMPDIR" LANG=en_US.UTF-8 node test/live-usage.js

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mou158-live-'));
const DATA = path.join(ROOT, 'data');
const HOME_DIR = path.join(ROOT, 'home', 'fakeok');
const BIN = path.join(ROOT, 'bin');
const TOKEN = 'mou158-live-token';
const PORT = 18311;
const BASE = `http://127.0.0.1:${PORT}`;

fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(HOME_DIR, { recursive: true });
fs.mkdirSync(BIN, { recursive: true });
fs.writeFileSync(path.join(DATA, 'auth.json'), JSON.stringify({ token: TOKEN }), { mode: 0o600 });
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
  host: '127.0.0.1', port: PORT,
  dbPath: path.join(DATA, 'mousecrew.db'),
  archivePath: path.join(DATA, 'archive.jsonl'),
  projectsDir: path.join(DATA, 'projects'),
  tokenFile: path.join(DATA, 'auth.json'),
  nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
  notify: { type: 'none' }, remoteBridge: { enabled: false },
}));
fs.writeFileSync(path.join(DATA, 'agents.json'), JSON.stringify({
  agents: [
    {
      id: 'fakeok', displayName: 'FakeOK', transport: 'local', runner: 'pi',
      workDir: HOME_DIR,
      permissions: 'never', idleTimeoutMs: 4_000, turnIdleMs: 60_000, turnHardMs: 120_000,
      pi: { provider: 'kimi-coding', model: 'k3-live', command: [path.join(BIN, 'fake-pi.sh')], sessionDir: path.join(DATA, 'pi-sessions'), extensions: [], args: [] },
    },
  ],
}, null, 2));
// fake pi: answers the get_state handshake, then per prompt two assistant
// message_ends (a turn calls the model more than once when tools run) with full
// usage, then settles.
fs.writeFileSync(path.join(BIN, 'fake-pi.sh'), `#!/bin/bash
while IFS= read -r line; do
  case "$line" in
    *'"get_state"'*)
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"fake-usage-session","isStreaming":false}}'
      ;;
    *'"prompt"'*)
      echo '{"type":"message_end","message":{"role":"assistant","provider":"kimi-coding","model":"k3-live","stopReason":"stop","content":[{"type":"text","text":"first half"}],"usage":{"input":1200,"output":60,"cacheRead":1000,"cacheWrite":50,"reasoning":8,"cost":{"total":0.011}}}}'
      echo '{"type":"message_end","message":{"role":"assistant","provider":"kimi-coding","responseModel":"k3-live-fast","model":"k3-live","stopReason":"stop","content":[{"type":"text","text":"second half"}],"usage":{"input":800,"output":40,"cacheRead":700,"cacheWrite":0,"reasoning":0,"cost":{"total":0.007}}}}'
      echo '{"type":"agent_settled"}'
      ;;
  esac
done
`);
fs.chmodSync(path.join(BIN, 'fake-pi.sh'), 0o755);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CHILDREN = [];
function sweep() { for (const c of CHILDREN) { try { c.kill('SIGKILL'); } catch {} } }

function startServer() {
  const child = spawn(process.execPath, [
    path.join(__dirname, 'live-logbook-server.js'), ROOT, '',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  CHILDREN.push(child);
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => { if (chunk.toString().includes('LIVE-READY')) resolve(); });
    child.on('exit', () => reject(new Error(`server died: ${stderr.slice(-500)}`)));
    setTimeout(() => reject(new Error('server never ready')), 20_000);
  });
  return { child, ready };
}

async function call(route, { method = 'GET', body, token = TOKEN } = {}) {
  const res = await fetch(BASE + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

const show = (label, value) => console.log(`\n=== ${label} ===\n${JSON.stringify(value, null, 2)}`);

async function chat(text) {
  const res = await call('/api/agent/fakeok/chat', { method: 'POST', body: { message: text } });
  return res;
}

async function main() {
  let server = startServer();
  await server.ready;

  const c1 = await chat('first turn');
  const c2 = await chat('second turn');
  if (c1.status !== 200 || c2.status !== 200) throw new Error(`the turns did not run: ${c1.status}/${c2.status}`);
  await sleep(300);

  const byAgent = await call('/api/usage?by=agent');
  const byModel = await call('/api/usage?by=model');
  const byDay = await call('/api/usage?by=day');
  const noToken = await call('/api/usage', { token: null });
  show('1. after two turns (two calls each)', {
    byAgent: byAgent.body, byModel: byModel.body.groups, byDay: byDay.body.groups,
    noTokenStatus: noToken.status,
  });

  // restart the backend; the rows must survive
  server.child.kill('SIGTERM');
  await sleep(800);
  server = startServer();
  await server.ready;
  const afterRestart = await call('/api/usage?by=agent');
  show('2. after a backend restart', { byAgent: afterRestart.body });

  const group = afterRestart.body.groups.find((row) => row.key === 'fakeok');
  const ok = group && group.calls === 4 && group.input === 4000 && group.output === 200
    && group.cacheRead === 3400 && group.cacheWrite === 100 && group.reasoning === 16
    && Math.abs(group.listPriceUsd - 0.036) < 1e-9 && group.withoutListPrice === 0
    && byModel.body.groups.some((row) => row.key === 'k3-live-fast' && row.calls === 2)
    && byDay.body.groups.length === 1 && noToken.status === 401;
  console.log(ok ? '\nLIVE-OK' : '\nLIVE-FAIL');
  sweep();
  process.exit(ok ? 0 : 1);
}

process.on('uncaughtException', (error) => { console.error('LIVE-FAIL', error); sweep(); process.exit(1); });
main().catch((error) => { console.error('LIVE-FAIL', error); sweep(); process.exit(1); });
