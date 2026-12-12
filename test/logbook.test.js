const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const express = require('express');

const { LogBook, FILE_NAME } = require('../src/lib/logbook');
const { createLogsRouter } = require('../src/routes/logs');
const { createRequireToken } = require('../src/lib/require-token');
const assertPrivateFile = require('./assert-private-file');

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-logbook-'));
}

function readLines(dir) {
  const file = path.join(dir, FILE_NAME);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('a fresh book writes numbered lines on disk and reads them back', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.append({ level: 'info', agent: 'kimi', kind: 'process-start', text: 'process started (new session)' });
  book.append({ level: 'warn', agent: 'kimi', kind: 'stderr', text: 'something on stderr' });
  const lines = readLines(dir);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].seq, 1);
  assert.equal(lines[1].seq, 2);
  assert.equal(lines[0].agent, 'kimi');
  assert.equal(lines[0].level, 'info');
  assert.equal(lines[1].level, 'warn');
  assert.ok(!Number.isNaN(Date.parse(lines[0].ts)));

  const result = book.query();
  assert.deepEqual(result.entries.map((entry) => entry.seq), [1, 2]);
  assert.equal(result.oldest, 1);
  assert.equal(result.newest, 2);
  book.close();
});

test('directory and file permissions are 700 and 600', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.append({ text: 'x' });
  assertPrivateFile(dir, () => assert.equal(fs.statSync(dir).mode & 0o777, 0o700));
  assertPrivateFile(path.join(dir, FILE_NAME), () => assert.equal(fs.statSync(path.join(dir, FILE_NAME)).mode & 0o777, 0o600));
  book.close();
});

test('reopening the same directory continues the sequence instead of restarting it', () => {
  const dir = makeDir();
  const first = new LogBook(dir);
  first.append({ text: 'one' });
  first.append({ text: 'two' });
  first.close();

  const second = new LogBook(dir);
  const entry = second.append({ text: 'three' });
  assert.equal(entry.seq, 3);
  assert.deepEqual(second.query().entries.map((row) => row.seq), [1, 2, 3]);
  second.close();
});

test('appends are on disk before close (kill -9 safety: every recorded line survives)', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.append({ text: 'durable' });
  const onDisk = readLines(dir);
  assert.equal(onDisk.length, 1);
  assert.equal(onDisk[0].text, 'durable');
  book.close();
});

test('a closed book forgets its file number: a late line never lands in the file that now holds it', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.append({ text: 'before close' });
  book.close();
  const other = path.join(dir, 'other.bin');
  fs.writeFileSync(other, Buffer.alloc(64));
  const fd = fs.openSync(other, 'r+');
  try {
    assert.throws(() => book.append({ level: 'warn', text: 'late line after close' }), /logbook is closed/);
  } finally { fs.closeSync(fd); }
  assert.deepEqual(fs.readFileSync(other), Buffer.alloc(64), 'the file that took the freed number is untouched');
  assert.throws(() => book.removeRetracted('kimi', '2026-01-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z'), /logbook is closed/);
  assert.deepEqual(readLines(dir).map((line) => line.text), ['before close']);
  assert.equal(book.query().entries.length, 1, 'reading a closed book still answers from what it already holds');
});

test('a closed book still reads lines past its cache from the file, through read-only handles it closes again', (t) => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.append({ text: 'the very first line' });
  for (let n = 2; n <= 2001; n++) book.append({ text: `line ${n}` });   // one more than the parsed cache keeps
  assert.deepEqual(book.query({ before: 2 }).entries.map((e) => e.text), ['the very first line'], 'setup: line 1 is only on disk');
  book.close();
  const file = path.join(dir, FILE_NAME);
  const bytesBefore = fs.readFileSync(file);
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  const opened = [];
  const closed = [];
  t.mock.method(fs, 'openSync', (...args) => { const fd = originalOpen(...args); opened.push({ flags: args[1], fd }); return fd; });
  t.mock.method(fs, 'closeSync', (fd) => { closed.push(fd); return originalClose(fd); });
  assert.deepEqual(book.query({ before: 2 }).entries.map((e) => e.text), ['the very first line'], 'a closed book still answers from the file');
  assert.deepEqual(book.query({ q: 'very first' }).entries.map((e) => e.seq), [1], 'a search reaches it the same way');
  t.mock.restoreAll();
  assert.ok(opened.length > 0, 'the line past the cache was read from the file');
  assert.deepEqual(opened.map((o) => o.flags), opened.map(() => 'r'), 'only read-only handles were opened; the write handle stayed shut');
  assert.deepEqual(closed, opened.map((o) => o.fd), 'every read handle was closed again');
  assert.throws(() => book.append({ text: 'still closed' }), /logbook is closed/);
  assert.deepEqual(fs.readFileSync(file), bytesBefore, 'the log file is unchanged');
});

test('growing past the cap drops the oldest lines without renumbering', () => {
  const dir = makeDir();
  const book = new LogBook(dir, { maxBytes: 16 * 1024 });
  for (let i = 0; i < 400; i++) {
    book.append({ agent: 'kimi', kind: 'stderr', text: `line ${i} ${'x'.repeat(80)}` });
  }
  const size = fs.statSync(path.join(dir, FILE_NAME)).size;
  assert.ok(size <= 16 * 1024, `file stays under the cap, got ${size}`);
  const result = book.query({ limit: 500 });
  assert.ok(result.oldest > 1, `oldest moved forward, got ${result.oldest}`);
  assert.equal(result.newest, 400);
  const seqs = result.entries.map((entry) => entry.seq);
  assert.deepEqual([...seqs].sort((a, b) => a - b), seqs, 'entries stay ascending');
  assert.equal(seqs[0], result.oldest);

  // an `after` pointing into the dropped region resumes from the oldest surviving line
  const resumed = book.query({ after: 1, limit: 3 });
  assert.equal(resumed.entries[0].seq, result.oldest);

  // and the book keeps writing after a trim
  const more = book.append({ text: 'after trim' });
  assert.equal(more.seq, 401);
  book.close();
});

test('text is clipped at 500 chars without splitting a surrogate pair', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  const entry = book.append({ text: 'a'.repeat(600) });
  assert.equal(entry.text.length, 500);
  const emoji = book.append({ text: `${'b'.repeat(499)}🐹 tail` });
  assert.equal(emoji.text.length, 499, 'the half of a split surrogate pair is dropped, not kept');
  assert.ok(!emoji.text.endsWith('🐹'));
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(emoji)));
  const roundTrip = readLines(dir).at(-1);
  assert.equal(roundTrip.text, emoji.text);
  book.close();
});

test('recordFlow maps kinds to levels and skips process (stderr travels via log)', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.recordFlow({ agent: 'kimi', kind: 'process', text: 'stderr · noisy' });
  assert.equal(readLines(dir).length, 0);
  book.recordFlow({ agent: 'kimi', kind: 'process-error', text: 'process exited (code 3) · restarting in 2s (attempt 1)' });
  book.recordFlow({ agent: 'kimi', kind: 'retry', text: 'retrying' });
  book.recordFlow({ agent: 'kimi', kind: 'recovered', text: 'recovered' });
  book.recordFlow({ agent: 'kimi', kind: 'error', text: 'model exploded' });
  book.recordFlow({ agent: 'kimi', kind: 'process-error', level: 'info', text: 'process exited (code 0) · restarting in 2s (attempt 1)' });
  const lines = readLines(dir);
  assert.deepEqual(lines.map((line) => line.level), ['error', 'warn', 'info', 'error', 'info']);
  assert.deepEqual(lines.map((line) => line.kind), ['process-error', 'retry', 'recovered', 'error', 'process-error']);
  book.close();
});

test('recordAgentLog shapes turns and stderr', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.recordAgentLog({ agent: 'kimi', kind: 'turn-start', source: 'group', message: 'turn started (source group)' });
  book.recordAgentLog({ agent: 'kimi', kind: 'turn-end', outcome: 'finished', source: 'group', durationMs: 4200, message: '' });
  book.recordAgentLog({ agent: 'kimi', kind: 'turn-end', outcome: 'failed', source: 'dm', durationMs: 1500, message: 'model said no' });
  book.recordAgentLog({ agent: 'kimi', kind: 'turn-end', outcome: 'process-lost', source: 'dm', durationMs: 900, message: 'process exited (code 3) mid-turn' });
  book.recordAgentLog({ agent: 'kimi', kind: 'turn-end', outcome: 'interrupted', source: 'dm', durationMs: 700, message: '' });
  book.recordAgentLog({ agent: 'kimi', kind: 'stderr', message: 'diagnostic line' });
  book.recordAgentLog({ agent: 'kimi', message: 'plain log with no kind' });
  const lines = readLines(dir);
  assert.equal(lines[0].text, 'turn started (source group)');
  assert.equal(lines[1].text, 'turn finished in 4.2s (source group)');
  assert.equal(lines[1].level, 'info');
  assert.equal(lines[2].text, 'turn failed in 1.5s (source dm) · model said no');
  assert.equal(lines[2].level, 'error');
  assert.equal(lines[3].level, 'error');
  assert.equal(lines[4].level, 'info');
  assert.equal(lines[5].level, 'warn');
  assert.equal(lines[6].level, 'info');
  assert.equal(lines[6].kind, 'log');
  book.close();
});

test('process-start / restart-scheduled / idle-shutdown event twins are skipped (say side records them)', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.recordAgentLog({ agent: 'kimi', kind: 'process-start', message: 'process started (new session)' });
  book.recordAgentLog({ agent: 'kimi', kind: 'restart-scheduled', message: 'restarting in 2000ms (attempt 1)' });
  book.recordAgentLog({ agent: 'kimi', kind: 'idle-shutdown', message: 'idle for 60min — standing down' });
  assert.equal(readLines(dir).length, 0, 'the say side owns these three kinds now');
  book.close();
});

test('the three process-error texts with a say twin are skipped; real exit flows stay', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.recordFlow({ agent: 'kimi', kind: 'process-error', text: 'process error · boom' });
  book.recordFlow({ agent: 'kimi', kind: 'process-error', text: 'process crashed repeatedly · session discarded and restarted' });
  book.recordFlow({ agent: 'kimi', kind: 'process-error', text: '最后那条命令 1 分钟没输出，窗口已停掉重起' });
  assert.equal(readLines(dir).length, 0, 'the say side owns these three');
  book.recordFlow({ agent: 'kimi', kind: 'process-error', text: 'process exited (code 3) · restarting in 2s (attempt 1)' });
  const lines = readLines(dir);
  assert.equal(lines.length, 1, 'exit flows are not twins and are still recorded');
  assert.equal(lines[0].level, 'error');
  book.close();
});

test('recordServerStart puts the startup laps after the agents count and leaves the rest as it was', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  const before = 'server started · version 1.2.3 · pid 4242 · listening on http://127.0.0.1:8787 · 3 agents';
  book.recordServerStart({ version: '1.2.3', pid: 4242, host: '127.0.0.1', port: 8787, agents: 3 });
  book.recordServerStart({ version: '1.2.3', pid: 4242, host: '127.0.0.1', port: 8787, agents: 3,
    startup: 'startup 37012 ms (boot 36200 · config 300 · build 410 · listen 102)' });
  const lines = readLines(dir);
  assert.equal(lines[0].text, before);
  assert.equal(lines[1].text, `${before} · startup 37012 ms (boot 36200 · config 300 · build 410 · listen 102)`);
  book.close();
});

test('recordServerStart/Stop/Fatal keep agent null and shape the text', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.recordServerStart({ version: '1.2.3', pid: 4242, host: '127.0.0.1', port: 8787, agents: 3 });
  book.recordServerStop('SIGTERM');
  book.recordFatal(new Error('boom'), 'uncaughtException');
  const lines = readLines(dir);
  assert.deepEqual(lines.map((line) => line.agent), [null, null, null]);
  assert.deepEqual(lines.map((line) => line.kind), ['server-start', 'server-stop', 'fatal']);
  assert.ok(lines[0].text.includes('1.2.3'));
  assert.ok(lines[0].text.includes('4242'));
  assert.ok(lines[0].text.includes('8787'));
  assert.ok(lines[1].text.includes('SIGTERM'));
  assert.ok(lines[2].text.startsWith('uncaughtException: Error: boom'));
  assert.equal(lines[2].level, 'error');
  book.close();
});

// Both fatal shapes are exercised in real child processes: a throw crashes plain
// node with the monitor firing; with --unhandled-rejections=warn a rejection stays
// non-fatal and arrives as a process warning (the shape the Electron launcher has).
test('process handlers record a thrown error and the process still crashes the same', () => {
  const dir = makeDir();
  const script = `
    const { LogBook } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'lib', 'logbook.js'))});
    const book = new LogBook(${JSON.stringify(dir)});
    book.attachProcessHandlers();
    throw new Error('thrown somewhere');
  `;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 1, 'a throw still exits non-zero');
  assert.match(result.stderr, /thrown somewhere/, 'stderr keeps the original words');
  const lines = readLines(dir);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'fatal');
  assert.equal(lines[0].level, 'error');
  assert.ok(lines[0].text.startsWith('uncaughtException: '));
  assert.ok(lines[0].text.includes('Error: thrown somewhere'));
});

test('process handlers record a rejection warning without changing the outcome', () => {
  const dir = makeDir();
  const script = `
    const { LogBook } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'lib', 'logbook.js'))});
    const book = new LogBook(${JSON.stringify(dir)});
    book.attachProcessHandlers();
    Promise.reject(new Error('promise nobody caught'));
    setTimeout(() => {}, 200);
  `;
  const result = spawnSync(process.execPath, ['--unhandled-rejections=warn', '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, 'with =warn the process keeps running');
  assert.match(result.stderr, /promise nobody caught/);
  const lines = readLines(dir);
  // one rejection, one line: node's twin form-letter warning carries no original words
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'fatal');
  assert.ok(lines[0].text.startsWith('unhandledRejection: '));
  assert.ok(lines[0].text.includes('Error: promise nobody caught'));
  assert.ok(!lines[0].text.includes('This error originated'), 'the form letter is skipped');
});

test('process handlers record a default-mode rejection as fatal and the crash is unchanged', () => {
  const dir = makeDir();
  const script = `
    const { LogBook } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'lib', 'logbook.js'))});
    const book = new LogBook(${JSON.stringify(dir)});
    book.attachProcessHandlers();
    Promise.reject(new Error('promise nobody caught'));
  `;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.notEqual(result.status, 0, 'default mode still crashes');
  assert.match(result.stderr, /promise nobody caught/);
  const lines = readLines(dir);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'fatal');
});

test('detached handlers record nothing more', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.attachProcessHandlers();
  book.detachProcessHandlers();
  const script = `
    const { LogBook } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'lib', 'logbook.js'))});
    const book = new LogBook(${JSON.stringify(dir)});
    book.attachProcessHandlers();
    book.detachProcessHandlers();
    throw new Error('after detach');
  `;
  spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(readLines(dir).length, 0, 'nothing is recorded once detached');
  book.close();
});

// ---------- the read-only route ----------

const TOKEN = 'logs-route-test-token';

async function bootRoute(t, book) {
  const dir = makeDir();
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const gate = createRequireToken({ tokenFile });
  const requireToken = (req, res, next) => { if (gate(req, res, req.path)) next(); };
  const app = express();
  app.use(createLogsRouter({ logbook: book, requireToken }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  }));

  const call = async (queryString, { token = TOKEN } = {}) => {
    const res = await fetch(`${base}/api/logs${queryString}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty body */ }
    return { status: res.status, body: json };
  };
  return { call };
}

function seedBook() {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.recordServerStart({ version: '9.9.9', pid: 1, host: '127.0.0.1', port: 1, agents: 1 });
  book.recordAgentLog({ agent: 'kimi', kind: 'turn-start', source: 'dm', message: 'turn started (source dm)' });
  book.recordAgentLog({ agent: 'kimi', kind: 'stderr', message: 'kimi sneezed' });
  book.recordAgentLog({ agent: 'heng', kind: 'turn-start', source: 'group', message: 'turn started (source group)' });
  book.recordAgentLog({ agent: 'heng', kind: 'turn-end', outcome: 'failed', source: 'group', durationMs: 2000, message: 'broke' });
  return book;
}

test('GET /api/logs: default page, ascending order, and 401 without a token', async (t) => {
  const book = seedBook();
  const { call } = await bootRoute(t, book);
  const page = await call('');
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.entries.map((entry) => entry.seq), [1, 2, 3, 4, 5]);
  assert.equal(page.body.oldest, 1);
  assert.equal(page.body.newest, 5);
  const denied = await call('', { token: null });
  assert.equal(denied.status, 401);
  book.close();
});

test('GET /api/logs: after pages forward, before pages backward, both together is 400', async (t) => {
  const book = seedBook();
  const { call } = await bootRoute(t, book);
  const forward = await call('?after=2&limit=2');
  assert.deepEqual(forward.body.entries.map((entry) => entry.seq), [3, 4]);
  const backward = await call('?before=4&limit=2');
  assert.deepEqual(backward.body.entries.map((entry) => entry.seq), [2, 3]);
  const both = await call('?after=1&before=4');
  assert.equal(both.status, 400);
  assert.match(both.body.error, /只能给一个/);
  const junk = await call('?after=abc');
  assert.equal(junk.status, 400);
  const fraction = await call('?before=2.5');
  assert.equal(fraction.status, 400);
  book.close();
});

test('GET /api/logs: limit validation and the 500 ceiling', async (t) => {
  const book = seedBook();
  const { call } = await bootRoute(t, book);
  assert.equal((await call('?limit=999')).body.entries.length, 5);
  assert.equal((await call('?limit=abc')).status, 400);
  assert.equal((await call('?limit=0')).status, 400);
  assert.equal((await call('?limit=2')).body.entries.length, 2);
  book.close();
});

test('GET /api/logs: agent, server, level and q filters stack', async (t) => {
  const book = seedBook();
  const { call } = await bootRoute(t, book);
  const kimiOnly = await call('?agent=kimi');
  assert.deepEqual(kimiOnly.body.entries.map((entry) => entry.seq), [2, 3]);
  const serverOnly = await call('?server=1');
  assert.deepEqual(serverOnly.body.entries.map((entry) => entry.seq), [1]);
  assert.equal((await call('?server=1&agent=kimi')).status, 400);
  assert.equal((await call('?server=yes')).status, 400);
  const errors = await call('?level=error');
  assert.deepEqual(errors.body.entries.map((entry) => entry.seq), [5]);
  const warnUp = await call('?level=warn');
  assert.deepEqual(warnUp.body.entries.map((entry) => entry.seq), [3, 5]);
  assert.equal((await call('?level=info')).status, 400);
  const found = await call('?q=sneezed');
  assert.deepEqual(found.body.entries.map((entry) => entry.seq), [3]);
  const stacked = await call('?agent=heng&level=error&q=broke');
  assert.deepEqual(stacked.body.entries.map((entry) => entry.seq), [5]);
  const empty = await call('?q=nothing-matches-this');
  assert.deepEqual(empty.body.entries, []);
  book.close();
});

test('GET /api/logs: regex metacharacters in q are plain text, never an error', async (t) => {
  const book = seedBook();
  book.append({ agent: 'kimi', kind: 'stderr', text: 'weird (chunk) [v2] .* here' });
  const { call } = await bootRoute(t, book);
  for (const raw of ['.*', '(', '[', '(chunk)', '[v2]', '?q=.*']) {
    const query = raw.startsWith('?') ? raw : `?q=${encodeURIComponent(raw)}`;
    const page = await call(query);
    assert.equal(page.status, 200, `q=${raw} must not throw`);
  }
  const hit = await call(`?q=${encodeURIComponent('(chunk)')}`);
  assert.equal(hit.body.entries.length, 1);
  const noExpansion = await call(`?q=${encodeURIComponent('.*')}`);
  assert.equal(noExpansion.body.entries.length, 1, '.* matches the literal text, not everything');
  book.close();
});

test('GET /api/logs: an empty book answers with nulls, not an error', async (t) => {
  const dir = makeDir();
  const book = new LogBook(dir);
  const { call } = await bootRoute(t, book);
  const page = await call('');
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.entries, []);
  assert.equal(page.body.oldest, null);
  assert.equal(page.body.newest, null);
  book.close();
});

test('a half-written tail is cut away: later appends survive the next reopen, numbers intact', () => {
  const dir = makeDir();
  const first = new LogBook(dir);
  first.append({ text: 'one' });
  first.close();
  // what a crash mid-write leaves behind: a fragment glued to the end of the file
  fs.appendFileSync(path.join(dir, FILE_NAME), '{"seq":2,"ts":"');

  const second = new LogBook(dir);
  const accepted = second.append({ text: 'two' });
  assert.equal(accepted.seq, 2, 'the fragment does not claim a sequence number');
  second.close();

  const third = new LogBook(dir);
  const view = third.query();
  assert.deepEqual(view.entries.map((entry) => entry.seq), [1, 2], 'the accepted line survived the reopen');
  assert.equal(view.entries[1].text, 'two');
  assert.equal(third.append({ text: 'three' }).seq, 3, 'no number is reused');
  third.close();
});

test('a tail that is only a fragment truncates the book back to empty', () => {
  const dir = makeDir();
  fs.writeFileSync(path.join(dir, FILE_NAME), '{"seq":7,"ts":"2026-01-01', { mode: 0o600 });
  const book = new LogBook(dir);
  assert.equal(book.query().oldest, null);
  const entry = book.append({ text: 'fresh start' });
  assert.equal(entry.seq, 1);
  book.close();
  assert.deepEqual(readLines(dir).map((line) => line.seq), [1]);
});

test('an event flagged as paired with a flow is not recorded twice; each real failure still gets its line', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  // the manager's auto-wash catch emits exactly this pair per failure
  book.recordAgentLog({ agent: 'kimi', kind: 'log', message: 'automatic wash failed: boom', pairedWithFlow: true });
  book.recordFlow({ agent: 'kimi', kind: 'process-error', text: 'automatic wash failed: boom' });
  let lines = readLines(dir);
  assert.equal(lines.length, 1, 'one happening, one line');
  assert.equal(lines[0].kind, 'process-error');
  assert.equal(lines[0].level, 'error');

  // a second, later failure is its own happening and gets its own line
  book.recordAgentLog({ agent: 'kimi', kind: 'log', message: 'automatic wash failed: boom', pairedWithFlow: true });
  book.recordFlow({ agent: 'kimi', kind: 'process-error', text: 'automatic wash failed: boom' });
  lines = readLines(dir);
  assert.equal(lines.length, 2, 'two failures at different times are two lines');
  assert.deepEqual(lines.map((line) => line.seq), [1, 2]);
  book.close();
});

test('an extension- process flow is recorded as a warning; stderr still lands once', () => {
  const dir = makeDir();
  const book = new LogBook(dir);
  book.recordFlow({ agent: 'kimi', kind: 'process', id: 'extension-3', text: 'pi extension blew up: cannot read config' });
  // stderr arrives as both a plain process flow and a log event — only the log side counts
  book.recordFlow({ agent: 'kimi', kind: 'process', id: 'process-9', text: 'stderr · noisy line' });
  book.recordAgentLog({ agent: 'kimi', kind: 'stderr', message: 'noisy line' });
  const lines = readLines(dir);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].kind, 'extension');
  assert.equal(lines[0].level, 'warn');
  assert.equal(lines[0].agent, 'kimi');
  assert.match(lines[0].text, /pi extension blew up/);
  assert.equal(lines[1].kind, 'stderr');
  assert.equal(lines[1].level, 'warn');
  book.close();
});

test('append keeps a caller-supplied timestamp and can skip the mirror once', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-logbook-at-'));
  const prints = [];
  t.mock.method(console, 'log', (line) => prints.push(String(line)));
  const book = new LogBook(dir, { mirror: true });
  t.after(() => book.close());
  const said = book.append({ level: 'warn', kind: 'seats', text: 'said before the book', at: '2020-01-01T00:00:00.000Z' }, { mirror: false });
  assert.equal(said.ts, '2020-01-01T00:00:00.000Z', 'the line is stamped with when it happened');
  assert.deepEqual(prints, [], 'a catch-up write does not print a second time');
  const normal = book.append({ level: 'info', kind: 'seats', text: 'a normal line' });
  assert.notEqual(normal.ts, said.ts, 'default stamping is untouched');
  assert.deepEqual(prints, ['[seats] a normal line'], 'default mirroring is untouched');
});

// Rotation on Windows: the rename cannot cover an open file, an append-mode handle
// cannot truncate, and a closed descriptor number can be recycled inside the process.
// These pin the rotation/backoff/lost-handle cells; platform-expected values stay
// identical on POSIX.

test('a refused rename keeps every line, cleans the temp file, and retries after backoff', (t) => {
  const dir = makeDir();
  const file = path.join(dir, FILE_NAME);
  const book = new LogBook(dir, { maxBytes: 16 * 1024 });
  t.after(() => book.close());
  const written = [];
  let i = 0;
  const append = () => written.push(book.append({ text: `refused ${++i} ${'x'.repeat(100)}` }).seq);

  let blocker = null;
  let renameCalls = 0;
  if (process.platform === 'win32') {
    // a second handle holding the file makes the rename fail for real (no stub)
    blocker = fs.openSync(file, 'r');
    while (fs.statSync(file).size <= 16 * 1024) append();
    append();   // this one crosses the cap; the rename is refused behind the blocker
  } else {
    const denied = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const original = fs.renameSync;
    let once = true;
    t.mock.method(fs, 'renameSync', (...args) => {
      renameCalls++;
      if (once) { once = false; throw denied; }
      return original(...args);
    });
    while (renameCalls === 0) append();
  }
  if (process.platform === 'win32') {
    assert.ok(fs.statSync(file).size > 16 * 1024, 'the rename really was refused (still over the cap)');
  }
  assert.deepEqual(readLines(dir).map((l) => l.seq), written, 'the refused trim dropped nothing');
  assert.ok(!fs.existsSync(`${file}.trim-${process.pid}`), 'the temp file is cleaned up');
  append();
  assert.deepEqual(readLines(dir).map((l) => l.seq), written, 'the next line lands in the same file');
  if (blocker !== null) fs.closeSync(blocker);
  while (fs.statSync(file).size > 16 * 1024) append();
  assert.ok(fs.statSync(file).size <= 16 * 1024, 'the retry at the backoff point trims');
  assert.equal(book.query({ limit: 10000 }).newest, written.length, 'numbering is untouched');
  book.close();
});

test('a persistently refused rename is retried by bytes grown, not per line', (t) => {
  const dir = makeDir();
  const file = path.join(dir, FILE_NAME);
  const book = new LogBook(dir, { maxBytes: 16 * 1024 });
  t.after(() => book.close());
  const denied = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  const original = fs.renameSync;
  let refusing = true;
  let renameCalls = 0;
  t.mock.method(fs, 'renameSync', (...args) => {
    if (refusing) { renameCalls++; throw denied; }
    return original(...args);
  });
  const step = Math.ceil((16 * 1024) / 8);
  let size = 0, backoff = null, expected = 0;
  for (let n = 1; n <= 140; n++) {
    const entry = book.append({ text: `backoff ${n} ${'y'.repeat(110)}` });
    size += Buffer.byteLength(JSON.stringify(entry) + '\n');
    if (size > 16 * 1024 && (backoff === null || size >= backoff)) { expected++; backoff = size + step; }
  }
  assert.ok(expected >= 2, 'the test really covered more than one backoff point');
  assert.equal(renameCalls, expected, 'rename is tried at backoff points, not on every line');
  assert.equal(readLines(dir).length, 140, 'a stuck trim never loses a line');
  refusing = false;
  while (fs.statSync(file).size > 16 * 1024) book.append({ text: `release ${'z'.repeat(110)}` });
  assert.ok(fs.statSync(file).size <= 16 * 1024, 'the trim goes through once unblocked');
  book.close();
});

test('a failed reopen after the handle was closed never writes to a recycled descriptor', (t) => {
  for (const refuseRename of [false, true]) {
    const dir = makeDir();
    const file = path.join(dir, FILE_NAME);
    const book = new LogBook(dir, { maxBytes: 16 * 1024 });
    const texts = new Map();
    let count = 0;
    for (let n = 0; n < 140; n++) {   // enough appends that at least one trim already ran
      const text = `lost-${refuseRename} ${++count} ${'q'.repeat(100)}`;
      texts.set(count, text);
      book.append({ text });
    }
    assert.ok(book.query({ limit: 1 }).oldest > 1, 'setup: a trim really happened');
    const originalOpen = fs.openSync;
    const originalWrite = fs.writeSync;
    const originalRead = fs.readSync;
    const denied = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    let writeCalls = 0, readCalls = 0;
    t.mock.method(fs, 'writeSync', (...args) => { writeCalls++; return originalWrite(...args); });
    t.mock.method(fs, 'readSync', (...args) => { readCalls++; return originalRead(...args); });
    t.mock.method(fs, 'openSync', (target, flags, mode) => {
      if (target === file && flags === 'a+') throw denied;
      return originalOpen(target, flags, mode);
    });
    if (refuseRename) t.mock.method(fs, 'renameSync', () => { throw denied; });
    // append until one crosses the cap: its trim hits the stubs, yet the line is on disk
    const seqsBefore = readLines(dir).map((l) => l.seq);
    const countBefore = count;
    let trigger;
    let accumulated = 0;
    const room = 16 * 1024 - fs.statSync(file).size;
    while (accumulated <= room) {
      trigger = book.append({ text: 'lost-' + refuseRename + ' ' + ++count + ' ' + 'q'.repeat(100) });
      texts.set(count, trigger.text);
      accumulated += Buffer.byteLength(JSON.stringify(trigger) + '\n');
    }
    const onDisk = readLines(dir);
    assert.equal(onDisk[onDisk.length - 1].seq, trigger.seq, 'the trigger line is on disk');
    if (refuseRename) {
      const expected = [...seqsBefore];
      for (let s = countBefore + 1; s <= count; s++) expected.push(s);
      assert.deepEqual(onDisk.map((l) => l.seq), expected, 'rename refused: every line from before the attempt survived');
    }
    // a recycled descriptor number gets neither writes nor reads
    const sacFd = originalOpen(path.join(dir, 'sacrificial.txt'), 'w');
    const writesBefore = writeCalls, readsBefore = readCalls;
    assert.throws(() => book.append({ text: 'must not land' }));
    assert.equal(writeCalls, writesBefore, 'no write went to any descriptor while handle-less');
    assert.deepEqual(book.query({ q: 'sacrificial', limit: 50 }).entries, [], 'no read came from a recycled descriptor');
    assert.equal(readCalls, readsBefore, 'unreadable rows are skipped without touching a descriptor');
    assert.equal(fs.readFileSync(path.join(dir, 'sacrificial.txt'), 'utf8'), '', 'the recycled number stayed unused');
    fs.closeSync(sacFd);
    // after the block is gone the next append reopens and lands; offsets still match the disk
    t.mock.restoreAll();
    const recovered = book.append({ text: 'back again' });
    assert.ok(readLines(dir).some((l) => l.seq === recovered.seq && l.text === 'back again'));
    for (let n = 0; n < 140; n++) book.append({ text: `refill ${n} ${'r'.repeat(110)}` });
    for (const l of readLines(dir)) assert.equal(l.text, texts.get(l.seq) ?? l.text, 'offsets after recovery match the disk');
    book.close();
  }
});

test('a book opened already over the cap trims on the first append and stays private', (t) => {
  const dir = makeDir();
  const file = path.join(dir, FILE_NAME);
  const seeded = [];
  for (let n = 1; n <= 300; n++) {
    seeded.push(JSON.stringify({ seq: n, ts: '2026-01-01T00:00:00.000Z', level: 'info', agent: null, kind: 'log', text: `seed ${n} ${'y'.repeat(90)}` }) + '\n');
  }
  fs.writeFileSync(file, seeded.join(''), { mode: 0o600 });
  assert.ok(fs.statSync(file).size > 16 * 1024, 'seeded past the cap');
  const book = new LogBook(dir, { maxBytes: 16 * 1024 });
  t.after(() => book.close());
  const entry = book.append({ text: 'first after oversized open' });
  assert.equal(entry.seq, 301, 'numbering continues across the forced trim');
  assert.ok(fs.statSync(file).size <= 16 * 1024, 'the first append trims right away');
  assertPrivateFile(file, () => assert.equal(fs.statSync(file).mode & 0o777, 0o600));
  assertPrivateFile(dir, () => assert.equal(fs.statSync(dir).mode & 0o777, 0o700));
  book.close();
});

test('queries older than the tail cache hydrate from disk with the right offsets after trims', (t) => {
  const dir = makeDir();
  const book = new LogBook(dir, { maxBytes: 768 * 1024 });
  t.after(() => book.close());
  const texts = new Map();
  for (let n = 1; n <= 6000; n++) {
    const text = `hydrate line ${n} ${'z'.repeat(100)}`;
    texts.set(n, text);
    book.append({ text });
  }
  const { oldest, newest } = book.query({ limit: 1 });
  assert.equal(newest, 6000);
  assert.ok(newest - oldest > 2100, 'kept rows leave room outside the tail cache');
  const targets = [oldest + 5, oldest + 50];
  for (const seq of targets) {
    assert.ok(newest - seq > 2000, 'the target is outside the cache, hydrate really reads the disk');
  }
  const backwards = book.query({ before: targets[0] + 1, limit: 3 });
  assert.deepEqual(backwards.entries.map((e) => e.seq), [targets[0] - 2, targets[0] - 1, targets[0]]);
  const forwards = book.query({ after: targets[1] - 1, limit: 3 });
  assert.deepEqual(forwards.entries.map((e) => e.seq), [targets[1], targets[1] + 1, targets[1] + 2]);
  for (const e of [...backwards.entries, ...forwards.entries]) {
    assert.equal(e.text, texts.get(e.seq), 'every hydrated line is the one that was written');
  }
  book.close();
});

test('a short write to the trim temp file is written out in full before any rename', (t) => {
  const dir = makeDir();
  const file = path.join(dir, FILE_NAME);
  const book = new LogBook(dir, { maxBytes: 16 * 1024 });
  t.after(() => book.close());
  const texts = new Map();
  const append = (n) => { const text = `short ${n} ${'x'.repeat(100)}`; texts.set(n, text); book.append({ text }); };
  for (let n = 1; n <= 200; n++) append(n);
  // every buffered write (the trim's temp file; log lines are strings) lands one byte short
  const originalWrite = fs.writeSync;
  t.mock.method(fs, 'writeSync', (fd, buf, off, len, ...rest) =>
    Buffer.isBuffer(buf) && len > 1 ? originalWrite(fd, buf, off, len - 1, ...rest) : originalWrite(fd, buf, off, len, ...rest));
  for (let n = 201; n <= 260; n++) append(n);
  assert.ok(fs.statSync(file).size <= 16 * 1024, 'the trim still completed');
  const lines = readLines(dir);
  for (let n = 1; n < lines.length; n++) assert.equal(lines[n].seq, lines[n - 1].seq + 1, 'no line silently dropped');
  for (const l of lines) assert.equal(l.text, texts.get(l.seq), 'every kept line is intact');
  const again = new LogBook(dir);
  t.after(() => again.close());
  assert.equal(again.append({ text: 'after short writes' }).seq, lines[lines.length - 1].seq + 1, 'numbering continues');
  again.close();
  book.close();
});

test('without a handle, queries skip rows outside the tail cache instead of touching a recycled descriptor', (t) => {
  const dir = makeDir();
  const file = path.join(dir, FILE_NAME);
  const book = new LogBook(dir, { maxBytes: 768 * 1024 });   // kept rows outnumber the 2000-line tail cache
  t.after(() => book.close());
  let n = 0;
  const append = () => book.append({ text: `uncached ${++n} ${'u'.repeat(100)}` });
  for (let i = 0; i < 6000; i++) append();
  const { oldest } = book.query({ limit: 1 });
  assert.ok(n - oldest > 2100, 'setup: rows outside the cache survive the trims');
  // lose the handle on the next trim: the rename succeeds, the reopen is refused
  const denied = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  const originalOpen = fs.openSync;
  const originalRead = fs.readSync;
  let readCalls = 0;
  t.mock.method(fs, 'readSync', (...args) => { readCalls++; return originalRead(...args); });
  t.mock.method(fs, 'openSync', (target, flags, mode) => {
    if (target === file && flags === 'a+') throw denied;
    return originalOpen(target, flags, mode);
  });
  const room = 768 * 1024 - fs.statSync(file).size;
  let accumulated = 0;
  let trigger;
  while (accumulated <= room) {
    trigger = append();
    accumulated += Buffer.byteLength(JSON.stringify(trigger) + '\n');
  }
  const oldestNow = book.query({ limit: 1 }).oldest;
  const target = oldestNow + 10;
  assert.ok(n - target > 2000, 'the target row is outside the cache: hydrate would read the disk');
  // a recycled descriptor number must get no reads; cache-covered rows still answer
  const sacFd = originalOpen(path.join(dir, 'sacrificial.txt'), 'w');
  const readsBefore = readCalls;
  const view = book.query({ after: target - 1, limit: 3 });
  assert.ok(view.entries.length > 0, 'the query does not throw and answers what the cache covers');
  for (const e of view.entries) assert.ok(n - e.seq < 2000, 'only cache-covered rows answer');
  assert.ok(!view.entries.some((e) => e.seq >= target && e.seq <= target + 2), 'the uncached rows are skipped');
  assert.equal(readCalls, readsBefore, 'no descriptor was read');
  assert.equal(fs.readFileSync(path.join(dir, 'sacrificial.txt'), 'utf8'), '', 'the recycled number stayed unused');
  fs.closeSync(sacFd);
  book.close();
});

test('a failed open of the trim temp file keeps the original file, the handle, and the line', (t) => {
  const dir = makeDir();
  const file = path.join(dir, FILE_NAME);
  const book = new LogBook(dir, { maxBytes: 16 * 1024 });
  t.after(() => book.close());
  let n = 0;
  const append = () => book.append({ text: `tmpfail ${++n} ${'x'.repeat(100)}` });
  for (let i = 0; i < 100; i++) append();
  const seqsBefore = readLines(dir).map((l) => l.seq);
  // the next trim cannot even open its temp file, once
  const denied = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  let once = true;
  t.mock.method(fs, 'openSync', (target, flags, mode) => {
    if (once && target === `${file}.trim-${process.pid}`) { once = false; throw denied; }
    return originalOpen(target, flags, mode);
  });
  let closes = 0;
  t.mock.method(fs, 'closeSync', (...args) => { closes++; return originalClose(...args); });
  // append until one crosses the cap: its trim fails at the temp-file step
  const room = 16 * 1024 - fs.statSync(file).size;
  let accumulated = 0;
  let trigger;
  while (accumulated <= room) {
    trigger = append();
    accumulated += Buffer.byteLength(JSON.stringify(trigger) + '\n');
  }
  assert.equal(closes, 0, 'the handle was never closed');
  assert.ok(!fs.existsSync(`${file}.trim-${process.pid}`), 'no temp file is left behind');
  const after = readLines(dir).map((l) => l.seq);
  assert.deepEqual(after, Array.from({ length: after.length }, (_, i) => after[0] + i), 'no gap appeared');
  assert.equal(after[0], seqsBefore[0], 'the original file lost nothing');
  assert.equal(after[after.length - 1], n, 'the triggering line is on disk');
  // the failure enters backoff; once past it the trim goes through (bounded: a stuck
  // trim must fail this test, never spin)
  for (let tries = 0; tries < 60 && fs.statSync(file).size > 16 * 1024; tries++) append();
  assert.ok(fs.statSync(file).size <= 16 * 1024, 'the retry trims within a bounded number of appends');
  book.close();
});

test('a failed write to the trim temp file is cleaned up and backed off', (t) => {
  const dir = makeDir();
  const file = path.join(dir, FILE_NAME);
  const book = new LogBook(dir, { maxBytes: 16 * 1024 });
  t.after(() => book.close());
  let n = 0;
  const append = () => book.append({ text: `enospc ${++n} ${'x'.repeat(100)}` });
  for (let i = 0; i < 100; i++) append();
  const seqsBefore = readLines(dir).map((l) => l.seq);
  // the temp file is created, then the first write into it fails, once
  const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  const originalWrite = fs.writeSync;
  let once = true;
  t.mock.method(fs, 'writeSync', (fd, buf, ...rest) => {
    if (once && Buffer.isBuffer(buf)) { once = false; throw full; }
    return originalWrite(fd, buf, ...rest);
  });
  const room = 16 * 1024 - fs.statSync(file).size;
  let accumulated = 0;
  let trigger;
  while (accumulated <= room) {
    trigger = append();
    accumulated += Buffer.byteLength(JSON.stringify(trigger) + '\n');
  }
  assert.ok(!fs.existsSync(`${file}.trim-${process.pid}`), 'the temp file is cleaned up');
  const after = readLines(dir).map((l) => l.seq);
  assert.deepEqual(after, Array.from({ length: after.length }, (_, i) => after[0] + i), 'no gap appeared');
  assert.equal(after[0], seqsBefore[0], 'the original file lost nothing');
  assert.equal(after[after.length - 1], n, 'the triggering line is on disk');
  append();
  assert.ok(fs.statSync(file).size > 16 * 1024, 'the trim is not retried before the backoff point');
  for (let tries = 0; tries < 60 && fs.statSync(file).size > 16 * 1024; tries++) append();
  assert.ok(fs.statSync(file).size <= 16 * 1024, 'the retry trims within a bounded number of appends');
  book.close();
});
