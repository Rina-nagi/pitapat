const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { normalizeAgent } = require('../src/config');
const { LogBook } = require('../src/lib/logbook');

// A persistent window whose child dies before reading stdin used to let the
// write's async EPIPE crash the whole backend — stdin had no error listener.
// The runtime now listens in one place: EPIPE stays silent (the child's
// 'close' decides the turn), other stdin errors only warn.

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.stdin.writable = true;
  proc.stdin.on('data', () => {});
  proc.kill = () => { proc.emit('close', 143); };
  return proc;
}

function makeRuntime(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-stdin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const book = new LogBook(dir, { mirror: false });
  t.after(() => { try { book.close(); } catch {} });
  const procs = [];
  const rt = new AgentRuntime(cfg, {
    dataDir: dir, logbook: book,
    spawn: () => { const p = fakeProcess(); procs.push(p); return p; },
  });
  t.after(() => { try { rt.destroy(); } catch {} });
  return { rt, procs, book };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const warnRows = book => book.query().entries
  .filter(row => row.level === 'warn' && row.text.includes('stdin'));

test('stdin EPIPE on a dead child is silent and close still decides the turn', async t => {
  const { rt, procs, book } = makeRuntime(t);
  let crashed = null;
  process.once('uncaughtException', e => { crashed = e; });
  rt.send('hello', { source: 'dm', caller: 'dm' }).catch(() => {});
  await tick();
  assert.equal(procs.length, 1);
  const proc = procs[0];
  proc.stdin.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await tick();
  await tick();
  assert.equal(crashed, null, 'EPIPE must not reach uncaughtException');
  assert.equal(warnRows(book).length, 0, 'EPIPE says nothing — close decides the turn');
  assert.equal(book.query().entries.filter(row => row.text.includes('stdin')).length, 0);
  proc.emit('close', 0, null);
  await tick();
  const withEpipe = rt.status().state;
  // Same sequence without EPIPE must land on the same state.
  const { rt: rt2, procs: procs2 } = makeRuntime(t);
  rt2.send('hello', { source: 'dm', caller: 'dm' }).catch(() => {});
  await tick();
  procs2[0].emit('close', 0, null);
  await tick();
  assert.equal(withEpipe, rt2.status().state,
    'the close after EPIPE produces the same outcome as without it');
});

test('other stdin errors warn once and close still decides the turn', async t => {
  const { rt, procs, book } = makeRuntime(t);
  rt.send('hello', { source: 'dm', caller: 'dm' }).catch(() => {});
  await tick();
  const proc = procs[0];
  proc.stdin.destroy(Object.assign(new Error('disk gone'), { code: 'EIO' }));
  await tick();
  await tick();
  assert.equal(warnRows(book).length, 1, 'a non-EPIPE stdin error leaves one warn line');
  proc.emit('close', 0, null);
  await tick();
  const { rt: rt2, procs: procs2 } = makeRuntime(t);
  rt2.send('hello', { source: 'dm', caller: 'dm' }).catch(() => {});
  await tick();
  procs2[0].emit('close', 0, null);
  await tick();
  assert.equal(rt.status().state, rt2.status().state);
});
