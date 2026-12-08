// live-console-intake.js — console-intake live check: the former console lines now live in the
// logbook AND on the console, each exactly once. Four steps, everything printed for
// the delivery note. Not part of `npm test` (the suite only runs test/*.test.js).
//
//   env -i HOME=$(mktemp -d) PATH="$PATH" TMPDIR="$TMPDIR" LANG=en_US.UTF-8 node test/live-console-intake.js

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mou151-live-'));
const DATA = path.join(ROOT, 'data');
const HOME_DIR = path.join(ROOT, 'home', 'mousecrew');
const BIN = path.join(ROOT, 'bin');
const TOKEN = 'mou151-live-token';
const WRONG_TOKEN = 'mou151-WRONG-token-should-never-appear-in-logs';
const PORT = 18242;
const BASE = `http://127.0.0.1:${PORT}`;
const LOGFILE = path.join(DATA, 'server-log.jsonl');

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
      permissions: 'never', idleTimeoutMs: 600_000, turnIdleMs: 3_000, turnHardMs: 30_000,
    },
  ],
}, null, 2));
// fake CLI: answers nothing for the first process (so the turn-idle timer kills it),
// then idles forever on the restart.
fs.writeFileSync(path.join(BIN, 'fake-ok.sh'), `#!/bin/bash
MARKER=${shellQuote(path.join(ROOT, 'fakeok-first'))}
if [ ! -f "$MARKER" ]; then
  touch "$MARKER"
  while IFS= read -r line; do :; done
fi
while IFS= read -r line; do
  echo '{"type":"assistant","message":{"content":[{"type":"text","text":"fake reply"}]}}'
  echo '{"type":"result","subtype":"success","is_error":false,"terminal_reason":"completed","result":"fake reply"}'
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
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => { if (chunk.toString().includes('LIVE-READY')) resolve(); });
    child.on('exit', () => reject(new Error(`server died: ${stderr.slice(-500)}`)));
    setTimeout(() => reject(new Error('server never ready')), 20_000);
  });
  return { child, ready, out: () => ({ stdout, stderr }) };
}

async function call(route, { method = 'GET', body, token = TOKEN } = {}) {
  const res = await fetch(BASE + route, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

function logLines() {
  if (!fs.existsSync(LOGFILE)) return [];
  return fs.readFileSync(LOGFILE, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function waitFor(predicate, what, timeoutMs = 20_000) {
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
  // ---- step 1: a wrong token shows up in the book (fingerprint only) AND on stderr
  const first = startServer();
  await first.ready;
  const denied = await call('/api/agents/status', { token: WRONG_TOKEN });
  await waitFor((lines) => lines.find((line) => line.kind === 'auth'), 'the 401 line');
  const authLines = (await call('/api/logs?server=1&kind-irrelevant=1&q=401')).body;
  const authLine = logLines().find((line) => line.kind === 'auth');
  const stderrHasIt = first.out().stderr.includes('401 /api/agents/status presented=');
  show('1. wrong token → one auth line (fingerprint only) + one stderr print', {
    httpStatus: denied.status,
    bookLine: authLine,
    tokenNeverAppears: !JSON.stringify(logLines()).includes(WRONG_TOKEN),
    stderrHasSameLine: stderrHasIt,
    stderrCount: first.out().stderr.split('401 /api/agents/status').length - 1,
  });

  // ---- step 2: the fake agent starts and gets killed — each event one line + one print
  await call('/api/group/chat', { method: 'POST', body: { message: '@fakeok answer me' } });
  await waitFor((lines) => lines.find((line) => line.kind === 'turn-end' && line.agent === 'fakeok'), 'fakeok turn-end');
  const fakeokLines = (await call('/api/logs?agent=fakeok&limit=50')).body.entries;
  const wanted = ['starting /', 'turn started', 'killing process', 'restarting in', 'turn process-lost'];
  const counts = {};
  for (const needle of wanted) {
    counts[needle] = fakeokLines.filter((line) => line.text.includes(needle)).length;
  }
  // mirror keeps the original stream split: info → stdout, warn/error → stderr
  const stdoutText = first.out().stdout;
  const stderrText = first.out().stderr;
  const inStdout = (needle) => stdoutText.split(needle).length - 1;
  const inStderr = (needle) => stderrText.split(needle).length - 1;
  const printedCounts = {
    'starting / (stdout)': inStdout('starting /'),
    'turn started (stdout)': inStdout('turn started'),
    'restarting in (stdout)': inStdout('restarting in'),
    'killing process (stderr)': inStderr('killing process'),
    'turn process-lost (stderr)': inStderr('turn process-lost'),
  };
  show('2. fakeok start + idle kill: one book line and one console print per event', {
    bookLines: fakeokLines.map(({ seq, level, kind, text }) => ({ seq, level, kind, text })),
    countsInBook: counts,
    countsOnConsole: printedCounts,
  });

  first.child.kill('SIGKILL');
  await new Promise((resolve) => first.child.on('exit', resolve));

  // ---- step 3: a broken config keeps startup refused on bare stderr, exit non-zero
  // (the refused line lives in src/server.js's require.main block — run the file itself
  // from a directory whose config.json is unreadable)
  const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mou151-bad-'));
  fs.writeFileSync(path.join(badRoot, 'config.json'), '{ this is not json');
  const bad = spawn(process.execPath, [
    path.join(__dirname, '..', 'src', 'server.js'),
  ], { cwd: badRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  CHILDREN.push(bad);
  let badStderr = '';
  bad.stderr.on('data', (chunk) => { badStderr += chunk.toString(); });
  const badExit = await new Promise((resolve) => bad.on('exit', resolve));
  show('3. broken config → startup refused on stderr, non-zero exit', {
    exitCode: badExit,
    refusedLine: badStderr.split('\n').find((line) => line.includes('startup refused')) || '(none)',
  });

  // ---- step 4: src/ console sweep — only the mirror and the refused line remain
  const { spawnSync } = require('node:child_process');
  const sweepResult = spawnSync('bash', ['-c',
    "grep -rnE \"console\\.(log|error|warn|info|debug)\" src/ | grep -v 'src/lib/logbook.js' || true",
  ], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  show('4. console.* left in src/ (outside logbook.js)', sweepResult.stdout.trim() || '(none)');

  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.rmSync(badRoot, { recursive: true, force: true });
}

main().then(
  () => { sweep(); console.log('\nLIVE-CHECK DONE'); process.exit(0); },
  (error) => { sweep(); console.error('\nLIVE-CHECK FAILED:', error); process.exit(1); },
);
