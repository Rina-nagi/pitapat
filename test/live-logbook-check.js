// live-logbook-check.js — logbook live check (the order's 现场验). Runs the real server in an
// isolated root with fake CLI processes standing in for agents, then walks the eight
// steps and prints everything for the delivery note.
//
// Run it isolated:
//   env -i HOME=$(mktemp -d) PATH="$PATH" TMPDIR="$TMPDIR" LANG=en_US.UTF-8 node test/live-logbook-check.js
//
// Not part of `npm test` (the suite only runs test/*.test.js).

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'live-logbook-'));
const DATA = path.join(ROOT, 'data');
const HOME_DIR = path.join(ROOT, 'home', 'mousecrew');
const BIN = path.join(ROOT, 'bin');
const TOKEN = 'live-check-token';
const PORT = 18241;
const BASE = `http://127.0.0.1:${PORT}`;
const CODEWORD = 'blargen-fizzle-9000';
const LOGFILE = path.join(DATA, 'server-log.jsonl');

fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(path.join(HOME_DIR, 'fakeok'), { recursive: true });
fs.mkdirSync(path.join(HOME_DIR, 'fakebad'), { recursive: true });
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
      permissions: 'never', idleTimeoutMs: 600_000,
    },
    {
      id: 'fakebad', displayName: 'FakeBad', transport: 'local', runner: 'claude',
      cliCommand: path.join(BIN, 'fake-bad.sh'), workDir: path.join(HOME_DIR, 'fakebad'),
      permissions: 'never', idleTimeoutMs: 600_000,
    },
  ],
}, null, 2));

fs.writeFileSync(path.join(BIN, 'fake-ok.sh'), `#!/bin/bash
while IFS= read -r line; do
  echo '{"type":"assistant","message":{"content":[{"type":"text","text":"fake reply"}]}}'
  echo '{"type":"result","subtype":"success","is_error":false,"terminal_reason":"completed","result":"fake reply"}'
done
`);
fs.writeFileSync(path.join(BIN, 'fake-bad.sh'), `#!/bin/bash
MARKER=${shellQuote(path.join(ROOT, 'fake-bad-ran'))}
IFS= read -r line
if [ ! -f "$MARKER" ]; then
  touch "$MARKER"
  echo ${shellQuote(`${CODEWORD} diagnostic burst`)} >&2
  exit 3
fi
while IFS= read -r line; do :; done
`);
fs.chmodSync(path.join(BIN, 'fake-ok.sh'), 0o755);
fs.chmodSync(path.join(BIN, 'fake-bad.sh'), 0o755);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const CHILDREN = [];
function sweepChildren() {
  for (const child of CHILDREN) { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
}

async function call(route, { method = 'GET', body, token = TOKEN } = {}) {
  const res = await fetch(BASE + route, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, body: json };
}

function startServer(mode = '') {
  const child = spawn(process.execPath, [path.join(__dirname, 'live-logbook-server.js'), ROOT, mode], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  CHILDREN.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', function wait(chunk) {
      if (chunk.toString().includes('LIVE-READY')) resolve();
    });
    child.on('exit', () => reject(new Error(`server died before ready: ${stderr.slice(-400)}`)));
    setTimeout(() => reject(new Error('server never became ready')), 15_000);
  });
  return { child, ready, output: () => ({ stdout, stderr }) };
}

function logLines() {
  if (!fs.existsSync(LOGFILE)) return [];
  return fs.readFileSync(LOGFILE, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function waitFor(predicate, what, timeoutMs = 12_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const hit = predicate(logLines());
    if (hit) return hit;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const show = (label, value) => console.log(`\n=== ${label} ===\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`);

async function main() {
  // ---- step 1: the server comes up and writes its own first line
  const first = startServer();
  await first.ready;
  await waitFor((lines) => lines.find((line) => line.kind === 'server-start'), 'server-start line');
  const started = await call('/api/logs?limit=5');
  show('1. GET /api/logs after boot — the 起来了 line', started.body.entries);

  // ---- step 2: fake agent spits the codeword on stderr and exits 3 mid-turn
  await call('/api/group/chat', { method: 'POST', body: { message: '@fakebad run the check' } });
  await waitFor((lines) => lines.find((line) => line.kind === 'turn-end' && line.agent === 'fakebad'), 'fakebad turn-end');
  const stderrLine = await call(`/api/logs?agent=fakebad&q=${CODEWORD}`);
  show('2a. stderr line carries the codeword and the agent id', stderrLine.body.entries);
  const errorLines = await call('/api/logs?agent=fakebad&level=error');
  show('2b. level=error for fakebad — exit code 3 and the lost turn', errorLines.body.entries.map(({ seq, level, kind, text }) => ({ seq, level, kind, text })));
  const filtered = await call(`/api/logs?q=${CODEWORD}`);
  show('2c. q= codeword across every agent', filtered.body.entries.map(({ seq, agent, kind, text }) => ({ seq, agent, kind, text })));

  // ---- step 3: a group-message turn writes its begin and end
  await call('/api/group/chat', { method: 'POST', body: { message: '@fakeok hello there' } });
  await waitFor((lines) => lines.find((line) => line.kind === 'turn-end' && line.agent === 'fakeok'), 'fakeok turn-end');
  const okLines = await call('/api/logs?agent=fakeok');
  show('3. group turn begin/end (fakeok)', okLines.body.entries.map(({ seq, kind, text }) => ({ seq, kind, text })));

  // ---- step 4: kill -9 keeps every recorded line; a restart continues the sequence
  const beforeKill = logLines().at(-1);
  first.child.kill('SIGKILL');
  await new Promise((resolve) => first.child.on('exit', resolve));
  const tailOnDisk = logLines().slice(-3);
  show('4a. last lines on disk after kill -9 (everything recorded survived)', tailOnDisk);
  const second = startServer();
  await second.ready;
  await waitFor((lines) => lines.filter((line) => line.kind === 'server-start').length === 2, 'second server-start');
  const afterRestart = logLines().at(-1);
  show('4b. seq before kill vs after restart', { lastBeforeKill: beforeKill.seq, firstAfterRestart: afterRestart.seq, text: afterRestart.text });

  // ---- step 5: flooding past the cap trims without renumbering
  // (the flood lands while no server holds the file, so the next boot re-indexes it)
  second.child.kill('SIGKILL');
  await new Promise((resolve) => second.child.on('exit', resolve));
  const flood = [];
  let seq = afterRestart.seq;
  const filler = (index) => JSON.stringify({
    seq: seq + 1 + index, ts: new Date().toISOString(), level: 'info', agent: 'fakeok',
    kind: 'stderr', text: `flood ${index} ${'x'.repeat(180)}`,
  }) + '\n';
  for (let i = 0; i < 45_000; i++) flood.push(filler(i));
  fs.appendFileSync(LOGFILE, flood.join(''));
  const sizeBefore = fs.statSync(LOGFILE).size;
  const third = startServer();
  await third.ready;
  // the two older server-start lines were trimmed away with the flood — the new one
  // carries the next sequence after the 45k flooded lines
  await waitFor((lines) => lines.find((line) => line.kind === 'server-start' && line.seq > afterRestart.seq + 40_000), 'third server-start');
  const sizeAfter = fs.statSync(LOGFILE).size;
  const state = await call('/api/logs?limit=1');
  show('5. flooded to ~10MB, then the server appended once more', {
    sizeBefore, sizeAfter, oldest: state.body.oldest, newest: state.body.newest,
  });

  // ---- step 7 (runs here while the file is full): polling with `after` is fast
  const t0 = performance.now();
  const polled = await call(`/api/logs?after=${state.body.newest - 500}&limit=500`);
  const elapsed = performance.now() - t0;
  show('7. polling the full book with after= (500 entries back)', { entries: polled.body.entries.length, ms: Number(elapsed.toFixed(1)) });

  third.child.kill('SIGKILL');
  await new Promise((resolve) => third.child.on('exit', resolve));

  // ---- step 6: the two fatal shapes, command-line launcher behavior unchanged
  const thrown = spawn(process.execPath, [path.join(__dirname, 'live-logbook-server.js'), ROOT, '--throw'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let thrownStderr = '';
  thrown.stderr.on('data', (chunk) => { thrownStderr += chunk.toString(); });
  const thrownExit = await new Promise((resolve) => thrown.on('exit', resolve));
  const fatalThrow = logLines().at(-1);
  show('6a. a thrown error: exit code, stderr original words, last log line', {
    exitCode: thrownExit,
    stderrHasOriginal: thrownStderr.includes('live-uncaught-logbook'),
    lastLine: fatalThrow,
  });

  const rejected = spawn(process.execPath, [path.join(__dirname, 'live-logbook-server.js'), ROOT, '--reject'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let rejectedStderr = '';
  rejected.stderr.on('data', (chunk) => { rejectedStderr += chunk.toString(); });
  const rejectedExit = await new Promise((resolve) => rejected.on('exit', resolve));
  const fatalReject = logLines().at(-1);
  show('6b. an uncaught rejection: exit code, stderr original words, last log line', {
    exitCode: rejectedExit,
    stderrHasOriginal: rejectedStderr.includes('live-rejection-logbook'),
    lastLine: fatalReject,
  });

  // ---- step 8: nothing stray in the repository
  const git = spawnSync('git', ['status', '--short'], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  show('8. git status --short in the repository', git.stdout.trim() || '(clean)');

  fs.rmSync(ROOT, { recursive: true, force: true });
}

main().then(
  () => { sweepChildren(); console.log('\nLIVE-CHECK DONE'); process.exit(0); },
  (error) => { sweepChildren(); console.error('\nLIVE-CHECK FAILED:', error); process.exit(1); },
);
