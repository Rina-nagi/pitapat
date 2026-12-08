const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { SessionLedger } = require('../src/lib/session-ledger');
const { readPersistedSessionStatus } = require('../src/lib/session-ledger-file');
const { normalizeAgent } = require('../src/config');
const { LogBook, FILE_NAME } = require('../src/lib/logbook');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-atomic-'));
  const file = path.join(dir, 'session_tester.json');
  const book = new LogBook(dir);
  const runtimes = [];
  const cfg = normalizeAgent({ id: 'tester', runner: 'pi', transport: 'local', workDir: dir });
  const start = () => {
    const runtime = new AgentRuntime(cfg, { dataDir: dir, logbook: book,
      spawn() { throw new Error('this test must not start a brain'); } });
    runtimes.push(runtime);
    return runtime;
  };
  t.after(() => { t.mock.restoreAll(); for (const runtime of runtimes) runtime.destroy(); book.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const lines = () => fs.readFileSync(path.join(dir, FILE_NAME), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const siblings = () => fs.readdirSync(dir).filter(name => name !== FILE_NAME);
  return { dir, file, start, lines, siblings };
}

function noPrivateText(f, lines, marker) {
  const raw = JSON.stringify(lines);
  assert.equal(raw.includes(marker), false);
  assert.equal(raw.includes(f.dir.replaceAll('\\', '/')), false);
  assert.equal(raw.includes(f.dir.replaceAll('/', '\\').replaceAll('\\', '\\\\')), false);
}

function corruptLog(f, marker, reason) {
  const lines = f.lines();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].agent, 'tester');
  assert.equal(lines[0].level, 'error');
  assert.match(lines[0].text, /session_tester\.json\.corrupt-\d+(?:-\d+)?/);
  assert.match(lines[0].text, reason);
  noPrivateText(f, lines, marker);
}

const badValues = [
  ['truncated', '{"sessions":[{"sessionId":"old"'], ['empty', ''], ['null', 'null'],
  ['number', '5'], ['array', '[]'], ['string', '"x"'], ['true', 'true'], ['false', 'false'],
];

for (const [label, raw] of badValues) {
  test(`ledger startup archives corrupt ${label} bytes before any save`, t => {
    const f = fixture(t);
    fs.writeFileSync(f.file, raw);
    const runtime = f.start();
    const backups = f.siblings().filter(name => name.startsWith('session_tester.json.corrupt-'));
    assert.equal(backups.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(f.dir, backups[0])), Buffer.from(raw));
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(runtime.sessionId, null);
    assert.equal(runtime.listSessions().sessions.length, 0);
    corruptLog(f, crypto.randomUUID(), label === 'truncated' || label === 'empty' ? /invalid-json/ : /not-object/);
    runtime.ensureLocalSession();
    assert.ok(JSON.parse(fs.readFileSync(f.file, 'utf8')).localSessionId);
    assert.deepEqual(fs.readFileSync(path.join(f.dir, backups[0])), Buffer.from(raw));
    f.start();
    assert.equal(f.lines().length, 1);
    assert.equal(f.siblings().filter(name => name.includes('.corrupt-')).length, 1);
  });
}

test('ledger startup logs exactly once without parse input or either directory spelling', t => {
  const f = fixture(t), marker = `p${crypto.randomBytes(2).toString('hex')}`;
  const raw = `${marker} broken ledger`;
  assert.throws(() => JSON.parse(raw), error => error.message.includes(marker));
  fs.writeFileSync(f.file, raw);
  f.start();
  corruptLog(f, marker, /invalid-json/);
});

test('ledger startup archives an unreadable directory without rewriting its contents', t => {
  const f = fixture(t);
  fs.mkdirSync(f.file);
  fs.writeFileSync(path.join(f.file, 'inside'), 'directory evidence');
  f.start();
  const [backup] = f.siblings();
  assert.match(backup, /^session_tester\.json\.corrupt-\d+$/);
  assert.equal(fs.readFileSync(path.join(f.dir, backup, 'inside'), 'utf8'), 'directory evidence');
  assert.equal(fs.existsSync(f.file), false);
  corruptLog(f, crypto.randomUUID(), /EISDIR/);
});

for (const directory of [false, true]) {
  test(`ledger archive collision preserves earlier evidence (${directory ? 'directory' : 'file'})`, t => {
    const f = fixture(t), stamp = 1700000000000;
    t.mock.method(Date, 'now', () => stamp);
    const base = `${f.file}.corrupt-${stamp}`;
    fs.writeFileSync(base, 'first evidence');
    fs.writeFileSync(`${base}-1`, 'second evidence');
    if (directory) { fs.mkdirSync(f.file); fs.writeFileSync(path.join(f.file, 'inside'), 'bad directory'); }
    else fs.writeFileSync(f.file, 'bad bytes');
    f.start();
    assert.equal(fs.readFileSync(base, 'utf8'), 'first evidence');
    assert.equal(fs.readFileSync(`${base}-1`, 'utf8'), 'second evidence');
    assert.equal(fs.readFileSync(directory ? path.join(`${base}-2`, 'inside') : `${base}-2`, 'utf8'), directory ? 'bad directory' : 'bad bytes');
    assert.equal(f.lines().length, 1);
    assert.ok(f.lines()[0].text.includes(path.basename(`${base}-2`)));
  });
}

for (const directory of [false, true]) {
  test(`ledger failed archive blocks every later save and session change (${directory ? 'directory' : 'file'})`, async t => {
    const f = fixture(t), marker = `p${crypto.randomBytes(2).toString('hex')}`;
    let parseMessage;
    assert.throws(() => JSON.parse(marker), error => { parseMessage = error.message; return parseMessage.includes(marker); });
    if (directory) { fs.mkdirSync(f.file); fs.writeFileSync(path.join(f.file, 'inside'), marker); }
    else fs.writeFileSync(f.file, marker);
    const rename = fs.renameSync;
    let archiveAttempts = 0;
    const mocked = t.mock.method(fs, 'renameSync', (from, to) => {
      if (from === f.file && String(to).includes('.corrupt-')) {
        archiveAttempts++;
        throw Object.assign(new Error(`private rename ${f.dir}`), { code: 'EACCES' });
      }
      return rename(from, to);
    });
    const runtime = f.start();
    corruptLog(f, marker, /archive-failed.*EACCES/);
    runtime.ensureLocalSession();
    assert.equal(runtime._saveSession(), false);
    const token = runtime.beginSessionChange();
    assert.ok(token);
    runtime.newSession(token);
    runtime.endSessionChange(token);
    const logged = f.lines().length;
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.lines().length, logged);
    assert.equal(archiveAttempts, 1);
    assert.equal(fs.readFileSync(directory ? path.join(f.file, 'inside') : f.file, 'utf8'), marker);
    assert.deepEqual(f.siblings(), ['session_tester.json']);
    noPrivateText(f, f.lines(), marker);
    assert.equal(f.lines().some(line => line.text.includes(parseMessage)), false);
    mocked.mock.restore();
    assert.equal(runtime._saveSession(), false);
    f.start();
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(f.siblings().filter(name => name.includes('.corrupt-')).length, 1);
  });
}

for (const existing of [false, true]) {
  for (const step of ['partial-write', 'fsync', 'rename']) {
    test(`ledger atomic save ${step} failure preserves ${existing ? 'existing bytes' : 'absence'}`, t => {
      const f = fixture(t), runtime = f.start();
      if (existing) runtime.ensureLocalSession();
      const old = existing ? fs.readFileSync(f.file) : null;
      let reached = false;
      const fail = () => { reached = true; throw Object.assign(new Error('simulated disk failure'), { code: 'EIO' }); };
      if (step === 'partial-write') {
        const write = fs.writeFileSync;
        t.mock.method(fs, 'writeFileSync', (target, data, ...rest) => {
          const bytes = Buffer.from(data);
          write(target, bytes.subarray(0, Math.floor(bytes.length / 2)), ...rest);
          fail();
        });
      } else if (step === 'fsync') t.mock.method(fs, 'fsyncSync', fail);
      else t.mock.method(fs, 'renameSync', fail);
      assert.equal(runtime._saveSession(), false);
      assert.equal(reached, true);
      if (existing) assert.deepEqual(fs.readFileSync(f.file), old);
      else assert.equal(fs.existsSync(f.file), false);
      assert.deepEqual(f.siblings(), existing ? ['session_tester.json'] : []);
      assert.equal(f.lines().length, 1);
      assert.match(f.lines()[0].text, /^session save failed:/);
    });
  }
  test(`ledger successful atomic save publishes exact JSON and cleans unique siblings (${existing ? 'replace' : 'create'})`, t => {
    const f = fixture(t), runtime = f.start();
    if (existing) { runtime.ensureLocalSession(); if (process.platform !== 'win32') fs.chmodSync(f.file, 0o400); }
    const directoryMode = fs.statSync(f.dir).mode;
    let written, synced = false;
    const temporaryNames = [], open = fs.openSync, write = fs.writeFileSync, sync = fs.fsyncSync, rename = fs.renameSync;
    t.mock.method(fs, 'openSync', (target, ...rest) => {
      if (String(target).startsWith(`${f.file}.`)) temporaryNames.push(String(target));
      return open(target, ...rest);
    });
    t.mock.method(fs, 'writeFileSync', (target, data, ...rest) => { written = data; return write(target, data, ...rest); });
    t.mock.method(fs, 'fsyncSync', fd => { assert.notEqual(fs.fstatSync(fd).isDirectory(), true); synced = true; return sync(fd); });
    t.mock.method(fs, 'renameSync', (from, to) => {
      assert.equal(synced, true); assert.equal(path.dirname(from), f.dir); assert.equal(to, f.file);
      return rename(from, to);
    });
    assert.equal(runtime._saveSession(), true);
    assert.equal(fs.readFileSync(f.file, 'utf8'), written);
    assert.equal(written, JSON.stringify(JSON.parse(written), null, 2));
    assert.deepEqual(f.siblings(), ['session_tester.json']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(f.file).mode & 0o777, existing ? 0o400 : 0o600);
    synced = false;
    assert.equal(runtime._saveSession(), true);
    assert.equal(temporaryNames.length, 2);
    assert.notEqual(temporaryNames[0], temporaryNames[1]);
    assert.equal(fs.statSync(f.dir).mode, directoryMode);
  });
}

test('ledger close failure preserves the original EIO and existing bytes without temporary files', t => {
  const f = fixture(t);
  const ledger = new SessionLedger({ dataDir: f.dir, name: 'tester', runner: 'pi' });
  const state = { todoSessions: {}, commands: null };
  ledger.save(state, 'write');
  const old = fs.readFileSync(f.file);
  const failure = Object.assign(new Error('simulated close EIO'), { code: 'EIO' });
  const close = fs.closeSync;
  let closed = 0;
  const mocked = t.mock.method(fs, 'closeSync', fd => { closed++; close(fd); throw failure; });
  assert.throws(() => ledger.save(state, 'write'), error => error === failure);
  mocked.mock.restore();
  assert.equal(closed, 1);
  assert.deepEqual(fs.readFileSync(f.file), old);
  assert.deepEqual(f.siblings(), ['session_tester.json']);
});

test('ledger absent startup is silent and creates no file', t => {
  const f = fixture(t);
  f.start();
  assert.deepEqual(f.siblings(), []);
  assert.deepEqual(f.lines(), []);
});

test('ledger valid objects keep permissive field loading', t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, JSON.stringify({ sessionId: 'old-session', sessions: [], compactions: -1, todoSessions: 'loose', commands: { runner: 'pi', items: [] } }));
  const runtime = f.start();
  assert.equal(runtime.sessionId, 'old-session');
  assert.equal(runtime.compactions, 0);
  assert.equal(runtime.listSessions().sessions[0].sessionId, 'old-session');
  assert.deepEqual(f.siblings(), ['session_tester.json']);
  assert.deepEqual(f.lines(), []);
});

for (const [label, raw] of [...badValues, ['missing', null], ['directory', null], ['valid', '{"compactions":3}']]) {
  test(`ledger unspawned status stays read-only (${label})`, t => {
    const f = fixture(t);
    if (label === 'directory') fs.mkdirSync(f.file);
    else if (raw !== null) fs.writeFileSync(f.file, raw);
    const before = f.siblings();
    for (let i = 0; i < 2; i++) assert.deepEqual(readPersistedSessionStatus(f.file, 'pi'), { compactions: label === 'valid' ? 3 : 0, washFailure: null });
    assert.deepEqual(f.siblings(), before);
    if (raw !== null) assert.deepEqual(fs.readFileSync(f.file), Buffer.from(raw));
    assert.deepEqual(f.lines(), []);
  });
}

test('ledger without an injected say reports corruption through createSay', t => {
  const f = fixture(t), prints = [];
  fs.writeFileSync(f.file, 'bad bytes');
  t.mock.method(console, 'error', text => prints.push(text));
  const ledger = new SessionLedger({ dataDir: f.dir, name: 'tester', runner: 'pi' });
  assert.equal(ledger.load(), null);
  assert.equal(prints.length, 1);
  assert.match(prints[0], /\[tester\].*session_tester\.json\.corrupt-/);
});

test('Windows exclusive ledger handle refuses replacement without partial bytes or temporary files', { skip: process.platform !== 'win32' && 'FileShare.None is a Windows sharing boundary' }, async t => {
  const f = fixture(t), runtime = f.start();
  runtime.ensureLocalSession();
  const old = fs.readFileSync(f.file);
  const script = `$f=[IO.File]::Open('${f.file.replaceAll("'", "''")}',[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None); try { [Console]::WriteLine('locked'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null } finally { $f.Dispose() }`;
  const scriptFile = path.join(f.dir, 'hold-ledger.ps1');
  fs.writeFileSync(scriptFile, script, 'utf8');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', scriptFile], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let timer;
  try {
    const [ready] = await Promise.race([once(child.stdout, 'data'), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('exclusive fixture not ready')), 5000); })]);
    clearTimeout(timer);
    assert.match(String(ready), /locked/);
    let code;
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (...args) => { try { return rename(...args); } catch (error) { code = error.code; throw error; } });
    assert.equal(runtime._saveSession(), false);
    assert.ok(['EBUSY', 'EPERM', 'EACCES'].includes(code), `native rename refusal: ${code}`);
    t.diagnostic(`native exclusive rename: ${code}`);
    assert.equal(runtime._saveSessionLater(), true);
    assert.equal(await runtime._sessionLedger.flush(), false);
    assert.ok(['EBUSY', 'EPERM', 'EACCES'].includes(code), `native daily rename refusal: ${code}`);
    t.diagnostic(`native exclusive daily rename: ${code}`);
  } finally {
    clearTimeout(timer); child.stdin.end('\n');
    try { await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => { child.kill(); reject(new Error('exclusive fixture did not exit')); }, 5000); })]); }
    finally { clearTimeout(timer); fs.unlinkSync(scriptFile); }
  }
  assert.deepEqual(fs.readFileSync(f.file), old);
  assert.deepEqual(f.siblings(), ['session_tester.json']);
});
