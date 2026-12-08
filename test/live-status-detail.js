// live-status-detail.js — status-detail live check: the server clock on /healthz, the
// in-turn step of a fake agent mid-turn, why the process went away after idle, and the
// same table through the crew board tool. Four steps, everything printed for the
// delivery note. Not part of `npm test` (the suite only runs test/*.test.js).
//
//   env -i HOME=$(mktemp -d) PATH="$PATH" TMPDIR="$TMPDIR" LANG=en_US.UTF-8 node test/live-status-detail.js

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mou153-live-'));
const DATA = path.join(ROOT, 'data');
const HOME_DIR = path.join(ROOT, 'home', 'mousecrew');
const BIN = path.join(ROOT, 'bin');
const TOKEN = 'mou153-live-token';
const PORT = 18243;
const BASE = `http://127.0.0.1:${PORT}`;
// a word that only ever exists inside the fake agent's reply text
const REPLY_WORD = 'mou153live-reply-word-never-in-status';

fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(path.join(HOME_DIR, 'fakeok'), { recursive: true });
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
      id: 'fakeok', displayName: 'FakeOK', transport: 'local', runner: 'claude',
      cliCommand: path.join(BIN, 'fake-ok.sh'), workDir: path.join(HOME_DIR, 'fakeok'),
      permissions: 'never', idleTimeoutMs: 4_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    },
  ],
}, null, 2));
// fake CLI: on each input line, wait 3s (so the turn stays in flight for probing),
// then answer in claude shapes.
fs.writeFileSync(path.join(BIN, 'fake-ok.sh'), `#!/bin/bash
while IFS= read -r line; do
  sleep 3
  echo '{"type":"system","subtype":"init","session_id":"fake-live"}'
  echo ${shellQuote(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `fake ${REPLY_WORD}` }] } }))}
  echo ${shellQuote(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: `fake ${REPLY_WORD}` }))}
done
`);
fs.chmodSync(path.join(BIN, 'fake-ok.sh'), 0o755);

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

async function call(route, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + route, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

const show = (label, value) => console.log(`\n=== ${label} ===\n${JSON.stringify(value, null, 2)}`);

async function main() {
  const { ready } = startServer();
  await ready;

  // ---- step 1: /healthz twice, two seconds apart
  const h1 = await call('/healthz');
  await sleep(2000);
  const h2 = await call('/healthz');
  show('1. /healthz twice, 2s apart', {
    first: { now: h1.body.now, startedAt: h1.body.startedAt },
    second: { now: h2.body.now, startedAt: h2.body.startedAt },
    nowMoved: Date.parse(h2.body.now) > Date.parse(h1.body.now),
    startedAtFixed: h1.body.startedAt === h2.body.startedAt,
    capabilities: h2.body.capabilities,
  });

  // ---- step 1b: nobody has spoken to the fake yet — the unspawned row still
  // carries the same three fields (state stays 'unspawned', never-started)
  const fresh = await call('/api/agents/status');
  show('1b. before anyone speaks to the fake (unspawned row)', {
    state: fresh.body.fakeok.state,
    activity: fresh.body.fakeok.activity,
    turn: fresh.body.fakeok.turn,
    process: fresh.body.fakeok.process,
  });

  // ---- step 2: a turn in flight — the fake sleeps 3s before answering
  const sent = await call('/api/agent/fakeok/chat', { method: 'POST', body: { message: 'probe the turn' } });
  if (sent.status !== 200 && sent.status !== 202) throw new Error(`chat rejected: ${sent.status} ${JSON.stringify(sent.body)}`);
  await sleep(1200);
  const mid = await call('/api/agents/status');
  show('2. mid-turn status (new fields only)', {
    state: mid.body.fakeok.state,
    activity: mid.body.fakeok.activity,
    turn: mid.body.fakeok.turn,
    process: mid.body.fakeok.process,
    processAlive: mid.body.fakeok.processAlive,
  });
  await sleep(3500); // let the fake finish the turn

  // ---- step 3: idleTimeoutMs is 4s — wait for the stand-down, then ask why it is away
  await sleep(6000);
  const idle = await call('/api/agents/status');
  show('3. after idle shutdown (new fields only)', {
    state: idle.body.fakeok.state,
    activity: idle.body.fakeok.activity,
    turn: idle.body.fakeok.turn,
    process: idle.body.fakeok.process,
    processAlive: idle.body.fakeok.processAlive,
  });

  // ---- step 4: the crew board tool hands back the same table, content-free
  const client = new Client({ name: 'live-status-check', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/crew`), {
    requestInit: { headers: { Authorization: `Bearer ${TOKEN}`, 'X-Mousecrew-Agent': 'fakeok' } },
  });
  await client.connect(transport);
  const result = await client.callTool({ name: 'status', arguments: {} });
  const text = result.content.find((c) => c.type === 'text')?.text || '';
  const board = JSON.parse(text);
  show('4. crew board status tool: same table for fakeok (new fields only)', {
    state: board.fakeok.state,
    activity: board.fakeok.activity,
    turn: board.fakeok.turn,
    process: board.fakeok.process,
  });
  show('4. forbidden-content scan of the whole board table', {
    replyWordPresent: text.includes(REPLY_WORD),
    tableLength: text.length,
  });
  await client.close();

  sweep();
  process.exit(0);
}

process.on('exit', sweep);
main().catch((error) => {
  console.error('LIVE CHECK FAILED:', error);
  sweep();
  process.exit(1);
});
