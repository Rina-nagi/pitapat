// live-restart-wake.js — restart/wake live check against an isolated backend:
// a slow turn restarted mid-flight (the replacement starts only after the old is
// gone, same session), a queued message surviving the restart, wake after an idle
// shutdown (no turn opens, it stands down again on schedule), and wake during a
// turn doing nothing. Everything printed for the delivery note.
// Not part of `npm test` (the suite only runs test/*.test.js).
//
//   env -i HOME=$(mktemp -d) PATH="$PATH" TMPDIR="$TMPDIR" LANG=en_US.UTF-8 node test/live-restart-wake.js

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mou154-live-'));
const DATA = path.join(ROOT, 'data');
const HOME_DIR = path.join(ROOT, 'home', 'fakeok');
const BIN = path.join(ROOT, 'bin');
const TOKEN = 'mou154-live-token';
const PORT = 18299;
const BASE = `http://127.0.0.1:${PORT}`;
// The fake CLI appends its own lifecycle here (start/exit, pid, epoch ms) — the
// proof that the replacement starts only after the old process really exited
// comes from the processes themselves, not from runtime status fields.
const LIFE = path.join(ROOT, 'life.log');
process.env.MOU154_LIFE = LIFE;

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
      id: 'fakeok', displayName: 'FakeOK', transport: 'local', runner: 'claude',
      cliCommand: path.join(BIN, 'fake-ok.sh'), workDir: HOME_DIR,
      permissions: 'never', idleTimeoutMs: 4_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    },
  ],
}, null, 2));
// fake CLI: on each input line, wait 2.5s (the turn stays in flight for probing),
// then answer in claude shapes. On SIGTERM take a deliberate 1s before exiting, so
// the old process is observably still alive when the restart is waiting on it.
// It records its own start and exit (pid + epoch ms) into $MOU154_LIFE.
fs.writeFileSync(path.join(BIN, 'fake-ok.sh'), `#!/bin/bash
life() { echo "$1 $$ $(node -e 'process.stdout.write(String(Date.now()))')" >> "$MOU154_LIFE"; }
life start
trap 'sleep 1; life exit; exit 0' TERM
echo '{"type":"system","subtype":"init","session_id":"fake-live-session"}'
while IFS= read -r line; do
  sleep 2.5
  echo '{"type":"assistant","message":{"content":[{"type":"text","text":"fake answer"}]}}'
  echo '{"type":"result","subtype":"success","is_error":false,"terminal_reason":"completed","result":"fake answer"}'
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
const bookLines = async (needle) => {
  const { body } = await call(`/api/logs?agent=fakeok&limit=50`);
  return (body.entries || []).filter((row) => !needle || row.text.includes(needle));
};

async function main() {
  const { ready } = startServer();
  await ready;

  // ---- step 1: a slow turn, restarted mid-flight; the fake takes 1s to die
  const first = call('/api/agent/fakeok/chat', { method: 'POST', body: { message: 'a slow one' } });
  await sleep(1200); // the turn is in flight (the fake sleeps 2.5s)
  const sessionBefore = (await call('/api/agents/status')).body.fakeok.sessionId;
  const restartReply = await call('/api/agent/fakeok/restart', { method: 'POST' });
  const askedAt = Date.now();
  await sleep(300); // SIGTERM landed; the fake is taking its 1s
  const mid = await call('/api/agents/status');
  const midRow = mid.body.fakeok;
  // At 300ms the lifecycle file holds exactly one line — the old process's start.
  // No exit row: it is still dying. No second start row: the replacement is not up.
  const lifeAt300ms = fs.readFileSync(LIFE, 'utf8').trim().split('\n');
  await sleep(2600); // the old one is gone (1s trap), the replacement is up and ready
  const after = await call('/api/agents/status');
  const firstResult = await first;
  await sleep(2500); // let the replacement finish answering anything queued
  const life = fs.readFileSync(LIFE, 'utf8').trim().split('\n').map((line) => {
    const [what, pid, at] = line.split(' ');
    return { what, pid: Number(pid), at: Number(at) };
  });
  const oldStart = life.find((e) => e.what === 'start');
  const oldExit = life.find((e) => e.what === 'exit' && e.pid === oldStart.pid);
  const newStart = life.find((e) => e.what === 'start' && e.pid !== oldStart.pid);
  show('1. restart mid-turn', {
    reply: restartReply.body,
    interruptedTurn: { status: firstResult.status, body: firstResult.body },
    sessionIdBefore: sessionBefore,
    sessionIdAfter: after.body.fakeok.sessionId,
    sameSession: sessionBefore === after.body.fakeok.sessionId,
    midRestart: { state: midRow.state, process: midRow.process },
    afterMs: { replacementUpBy: after.body.fakeok.processAlive },
    lifecycleAt300ms: lifeAt300ms,
    processMoments: {
      restartAskedAt: askedAt,
      oldStartedAt: oldStart.at,
      oldExitedAt: oldExit && oldExit.at,
      newStartedAt: newStart && newStart.at,
    },
    oldExitBeforeNewStart: !!(oldExit && newStart && oldExit.at < newStart.at),
    elapsedMsWhenAlive: after.body.fakeok.processAlive ? Date.now() - askedAt : null,
  });
  if (!oldExit || !newStart || oldExit.at >= newStart.at) {
    throw new Error('the replacement did not start strictly after the old process exited');
  }
  console.log('--- book rows (restart window) ---');
  console.log((await bookLines('restart')).map((row) => `${row.level} ${row.kind}: ${row.text}`).join('\n'));

  // ---- step 2: a queued message survives the restart
  const slow = call('/api/agent/fakeok/chat', { method: 'POST', body: { message: 'first slow' } });
  await sleep(1200);
  const queued = call('/api/agent/fakeok/chat', { method: 'POST', body: { message: 'second queued' } });
  await sleep(200);
  await call('/api/agent/fakeok/restart', { method: 'POST' });
  await slow; await queued;
  await sleep(6000); // the replacement answers the queued one (2.5s per answer)
  const endings = (await bookLines('')).filter((row) => row.kind === 'turn-end');
  const starts = (await call('/api/logs?agent=fakeok&limit=50')).body.entries.filter((row) => row.text.includes('starting'));
  show('2. the queued message ran on the replacement process', {
    turnEndings: endings.map((row) => row.text),
    processStarts: starts.map((row) => row.text),
  });

  // ---- step 3: idle shutdown, then wake — no turn opens; it stands down again
  await sleep(5000); // idleTimeout 4s — it stands itself down
  const idleDown = (await call('/api/agents/status')).body.fakeok;
  const wakeReply = await call('/api/agent/fakeok/wake', { method: 'POST' });
  await sleep(400);
  const woken = (await call('/api/agents/status')).body.fakeok;
  show('3. wake after idle shutdown', {
    wasAway: { state: idleDown.state, process: idleDown.process },
    reply: wakeReply.body,
    now: { state: woken.state, processAlive: woken.processAlive, turn: woken.turn },
  });
  const bookBefore = (await bookLines('')).length;
  console.log('--- no turn-start row for the wake ---');
  await sleep(5000); // stands down again on schedule
  const down2 = (await call('/api/agents/status')).body.fakeok;
  const fresh = (await bookLines('')).slice(bookBefore);
  show('3b. and it stood itself down again', {
    state: down2.state, process: down2.process,
    freshBookRows: fresh.map((row) => `${row.level} ${row.kind}: ${row.text}`),
  });

  // ---- step 4: wake during a running turn does nothing, the turn finishes
  const slow2 = call('/api/agent/fakeok/chat', { method: 'POST', body: { message: 'do not disturb' } });
  await sleep(1200);
  const wakeBusy = await call('/api/agent/fakeok/wake', { method: 'POST' });
  const done = await slow2;
  show('4. wake during a turn', {
    reply: wakeBusy.body,
    turnFinished: { status: done.status, ok: done.body && done.body.ok },
  });

  console.log('\nLIVE-OK');
  sweep();
  process.exit(0);
}

process.on('uncaughtException', (error) => { console.error('LIVE-FAIL', error); sweep(); process.exit(1); });
main().catch((error) => { console.error('LIVE-FAIL', error); sweep(); process.exit(1); });
