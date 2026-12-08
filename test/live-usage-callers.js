// live-usage-callers.js — billing/caller live check on an isolated backend: two fake pi
// windows (one oauth → subscription, one api_key → metered) are woken five ways
// (dm, group @, order wake, bridge heartbeat, auto-wash), then the per-call door
// and the billing-split summaries are printed whole.
// Not part of `npm test` (the suite only runs test/*.test.js).
//
//   env -i HOME=$(mktemp -d) PATH="$PATH" TMPDIR="$TMPDIR" LANG=en_US.UTF-8 node test/live-usage-callers.js

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mou168-live-'));
const DATA = path.join(ROOT, 'data');
const BIN = path.join(ROOT, 'bin');
const TOKEN = 'mou168-live-token';
const PORT = 18312;
const BASE = `http://127.0.0.1:${PORT}`;

fs.mkdirSync(DATA, { recursive: true });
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

function fakePi(file, authType, provider) {
  fs.writeFileSync(path.join(BIN, file), `#!/bin/bash
if [ "$1" = "auth" ]; then
  echo ${shellQuote(JSON.stringify({ status: 'ready', provider, authType }))}
  exit 0
fi
while IFS= read -r line; do
  case "$line" in
    *'"get_state"'*)
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"fake-caller-session","isStreaming":false}}'
      ;;
    *'"get_session_stats"'*)
      echo '{"type":"response","command":"get_session_stats","success":true,"data":{"contextUsage":{"tokens":1200,"contextWindow":200000}}}'
      ;;
    *'"prompt"'*)
      echo ${shellQuote(JSON.stringify({ type: 'message_end', message: { role: 'assistant', provider, model: 'm-live', stopReason: 'stop', content: [{ type: 'text', text: 'half' }], usage: { input: 1200, output: 60, cacheRead: 1000, cacheWrite: 50, reasoning: 8, cost: { total: 0.011 } } } }))}
      echo '{"type":"agent_settled"}'
      ;;
  esac
done
`);
  fs.chmodSync(path.join(BIN, file), 0o755);
}
fakePi('fake-pi-sub.sh', 'api_key', 'kimi-coding');
fakePi('fake-pi-meter.sh', 'api_key', 'deepseek');

fs.writeFileSync(path.join(DATA, 'agents.json'), JSON.stringify({
  agents: [
    {
      id: 'subwin', displayName: 'SubWin', transport: 'local', runner: 'pi',
      workDir: path.join(ROOT, 'home', 'subwin'), repos: ['server'],
      permissions: 'never', idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
      autoWash: { enabled: true, by: 'tokens', limit: 100 },
      pi: { provider: 'kimi-coding', model: 'm-live', command: [path.join(BIN, 'fake-pi-sub.sh')], sessionDir: path.join(DATA, 'pi-sessions-sub'), extensions: [], args: [] },
    },
    {
      id: 'meterwin', displayName: 'MeterWin', transport: 'local', runner: 'pi',
      workDir: path.join(ROOT, 'home', 'meterwin'), repos: ['server'],
      permissions: 'never', idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
      pi: { provider: 'deepseek', model: 'm-live', command: [path.join(BIN, 'fake-pi-meter.sh')], sessionDir: path.join(DATA, 'pi-sessions-meter'), extensions: [], args: [] },
    },
  ],
}, null, 2));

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
    child.on('exit', () => reject(new Error(`server died: ${stderr.slice(-800)}`)));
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

async function rows() {
  const res = await call('/api/usage/rows?limit=50');
  return res.body.rows;
}

async function waitRows(count, label, timeoutMs = 15_000) {
  const started = Date.now();
  for (;;) {
    const got = await rows();
    if (got.length >= count) return got;
    if (Date.now() - started > timeoutMs) throw new Error(`rows never reached ${count} after ${label}: ${JSON.stringify(got)}`);
    await sleep(200);
  }
}

async function main() {
  const server = startServer();
  await server.ready;
  console.log('\n=== 0. 预热两只窗口（wake 起进程，让 billing 认好） ===');
  console.log(JSON.stringify(await call('/api/agent/subwin/wake', { method: 'POST', body: {} })));
  console.log(JSON.stringify(await call('/api/agent/meterwin/wake', { method: 'POST', body: {} })));
  await sleep(500);

  console.log('=== 1. 私聊 subwin ===');
  console.log(JSON.stringify(await call('/api/agent/subwin/chat', { method: 'POST', body: { message: 'hi subwin' } })));
  await waitRows(1, 'dm');

  console.log('\n=== 2. 群里 @ meterwin ===');
  console.log(JSON.stringify(await call('/api/group/chat', { method: 'POST', body: { message: '@meterwin hello there', sender: 'human' } })));
  await waitRows(2, 'group');

  console.log('\n=== 3. 工单叫醒 subwin ===');
  await sleep(300);
  const created = await call('/api/orders', { method: 'POST', body: { title: 'live caller task', assignee: 'subwin', repo: 'server', actor: 'human' } });
  console.log(JSON.stringify(created.body));
  const dispatched = await call(`/api/orders/${created.body.id}/dispatch`, { method: 'POST', body: { actor: 'human' } });
  console.log(JSON.stringify(dispatched.body).slice(0, 200));
  await waitRows(3, 'order:wake');

  console.log('\n=== 4. 桥递心跳 meterwin（delivery: lifetick） ===');
  console.log(JSON.stringify(await call('/api/agent/meterwin/chat', { method: 'POST', body: { message: 'tick', delivery: 'lifetick' } })));
  await waitRows(4, 'heartbeat:bridge');

  console.log('\n=== 5. 洗脸 subwin（autoWash tokens 阈值触发） ===');
  await waitRows(5, 'wash', 25_000);

  const all = await call('/api/usage/rows?limit=50');
  console.log('\n=== GET /api/usage/rows?limit=50（整段回包，不节选） ===');
  console.log(JSON.stringify(all.body, null, 2));

  const sub = await call('/api/usage?by=agent&billing=subscription');
  console.log('\n=== GET /api/usage?by=agent&billing=subscription（整段回包） ===');
  console.log(JSON.stringify(sub.body, null, 2));

  const metered = await call('/api/usage?by=agent&billing=metered');
  console.log('\n=== GET /api/usage?by=agent&billing=metered（整段回包） ===');
  console.log(JSON.stringify(metered.body, null, 2));

  const expected = [
    { agent: 'meterwin', caller: 'heartbeat:bridge', billing: 'metered' },
    { agent: 'subwin', caller: 'order:wake', billing: 'subscription' },
    { agent: 'meterwin', caller: 'group', billing: 'metered' },
    { agent: 'subwin', caller: 'wash', billing: 'subscription' }, // the first 1200-token turn trips the 100-token auto-wash right away
    { agent: 'subwin', caller: 'dm', billing: 'subscription' },
  ];
  const actual = all.body.rows.map((r) => ({ agent: r.agent, caller: r.caller, billing: r.billing }));
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
    && sub.body.groups.find((g) => g.key === 'subwin')?.calls === 3
    && metered.body.groups.find((g) => g.key === 'meterwin')?.calls === 2
    && sub.body.groups.find((g) => g.key === 'meterwin') === undefined
    && metered.body.groups.find((g) => g.key === 'subwin') === undefined;
  if (!ok) {
    console.log('\nLIVE-FAIL — expected:', JSON.stringify(expected), 'actual:', JSON.stringify(actual));
    sweep();
    process.exit(1);
  }
  console.log('\nLIVE-OK');
  sweep();
  process.exit(0);
}

process.on('uncaughtException', (error) => { console.error('LIVE-FAIL', error); sweep(); process.exit(1); });
main().catch((error) => { console.error('LIVE-FAIL', error); sweep(); process.exit(1); });
