const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { fixture, holdWrite, failNextPublication } = require('./session-ledger-save-fixture.cjs');

function commands(rt, name) {
  rt._handleSignal({ type: 'commands:replace', commands: [{ name, execution: 'model' }] });
}

test('context model call count does not increase ledger publications', async t => {
  const publications = new Map();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    const result = rename(from, to);
    publications.set(to, (publications.get(to) || 0) + 1);
    return result;
  });
  const counts = [];
  for (const count of [1, 50]) {
    const f = fixture(t, `model-${count}`);
    const work = f.rt.send('one round', { source: 'dm' });
    await nextTurn();
    f.proc.say({ type: 'system', subtype: 'init', session_id: `cli-${count}` });
    const before = publications.get(f.rt.sessionFile) || 0;
    for (let index = 1; index <= count; index++) {
      f.proc.say({ type: 'assistant', session_id: `cli-${count}`,
        message: { content: [], usage: { input_tokens: index * 100 } } });
      await f.rt._sessionLedger.flush();
    }
    f.proc.say({ type: 'result', session_id: `cli-${count}`, result: 'done' });
    assert.equal((await work).text, 'done');
    await f.rt.destroy();
    assert.equal(f.read().contextTokens, count * 100);
    counts.push((publications.get(f.rt.sessionFile) || 0) - before);
  }
  assert.ok(counts[0] > 0, 'round completion really publishes the ledger');
  t.diagnostic(`ledger publications: 1 call=${counts[0]}, 50 calls=${counts[1]}`);
  assert.equal(counts[1], counts[0], 'model calls must not add ledger writes');
});

test('known-session registration persists every deferred order before the resumed turn ends', async t => {
  const f = fixture(t);
  const first = f.rt.send('first round', { source: 'dm' });
  await nextTurn();
  f.proc.say({ type: 'system', subtype: 'init', session_id: 'known-cli' });
  f.proc.say({ type: 'result', session_id: 'known-cli', result: 'first done' });
  await first;
  await f.rt._sessionLedger.flush();
  f.manager.prepareOrderResume('tester');
  f.manager.recordOrder('tester', 'ORD-RESUMED-1');
  f.manager.recordOrder('tester', 'ORD-RESUMED-2');
  const resumed = f.rt.send('resumed round', { source: 'dm' });
  await nextTurn();
  f.proc.say({ type: 'system', subtype: 'init', session_id: 'known-cli' });
  await f.rt._sessionLedger.flush();
  const during = f.read().sessions.find(entry => entry.sessionId === 'known-cli');
  f.proc.say({ type: 'result', session_id: 'known-cli', result: 'resumed done' });
  await resumed;
  await f.rt._sessionLedger.flush();
  assert.deepEqual(during.orderIds, ['ORD-RESUMED-1', 'ORD-RESUMED-2'], 'registered orders are durable before turn completion');
});

test('daily saves perform no synchronous write or flush and coalesce 100 changes into at most two writes', async t => {
  const f = fixture(t);
  f.rt.ensureLocalSession();
  const write = fs.writeFileSync, sync = fs.fsyncSync;
  let synchronousWrites = 0, synchronousFlushes = 0;
  t.mock.method(fs, 'writeFileSync', (...args) => { synchronousWrites++; return write(...args); });
  t.mock.method(fs, 'fsyncSync', (...args) => { synchronousFlushes++; return sync(...args); });
  assert.equal(f.rt._saveSession(), true);
  assert.ok(synchronousWrites > 0 && synchronousFlushes > 0, 'critical save is the positive control');
  synchronousWrites = synchronousFlushes = 0;
  if (process.platform !== 'win32') fs.chmodSync(f.rt.sessionFile, 0o400);
  const held = holdWrite(t, f);
  commands(f.rt, 'first');
  await held.entered;
  for (let index = 2; index <= 100; index++) commands(f.rt, `command-${index}`);
  assert.equal(held.writes(), 1);
  held.release();
  assert.equal(await f.rt._sessionLedger.flush(), true);
  held.verify();
  assert.equal(held.writes(), 2);
  assert.deepEqual(f.read().commands.items, [{ name: 'command-100', execution: 'model' }]);
  assert.equal(synchronousWrites, 0);
  assert.equal(synchronousFlushes, 0);
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.rt.sessionFile).mode & 0o777, 0o400);
});

test('a late daily write cannot overwrite the critical new-session commit', async t => {
  const f = fixture(t);
  const previous = f.rt.ensureLocalSession();
  const held = holdWrite(t, f);
  commands(f.rt, 'before-switch');
  await held.entered;
  commands(f.rt, 'latest');
  f.rt.newSession();
  const current = f.rt.localSessionId;
  assert.notEqual(current, previous);
  assert.equal(f.read().localSessionId, current, 'critical commit is durable before returning');
  held.release();
  assert.equal(await f.rt._sessionLedger.flush(), true);
  assert.equal(f.read().localSessionId, current, 'stale daily publication is rejected');
  assert.deepEqual(f.read().commands.items, [{ name: 'latest', execution: 'model' }]);
  assert.equal(f.read().sessions.length, 2);
});

test('replacing a runtime commits its latest state and serializes the next owner behind its old writer', async t => {
  const f = fixture(t);
  f.rt.ensureLocalSession();
  const held = holdWrite(t, f);
  commands(f.rt, 'old-in-flight');
  await held.entered;
  commands(f.rt, 'old-latest');
  assert.equal(f.manager.replace('tester', { ...f.rt.cfg, systemPrompt: 'replacement' }), true);
  const next = f.manager.runtime('tester');
  assert.notEqual(next, f.rt);
  assert.equal(f.read().commands.items[0].name, 'old-latest');
  commands(next, 'new-owner');
  await nextTurn();
  assert.equal(held.writes(), 1, 'new owner waits for the prior file handle');
  held.release();
  await Promise.all([f.rt._sessionLedger.flush(), next._sessionLedger.flush()]);
  held.verify();
  assert.equal(f.read().commands.items[0].name, 'new-owner');
});

for (const locked of [false, true]) {
  test(`replacement refuses a failed stop and retains the only ledger owner / session change=${locked}`, async t => {
    const f = fixture(t);
    const original = f.rt.ensureLocalSession();
    const held = holdWrite(t, f);
    commands(f.rt, 'old-in-flight');
    await held.entered;
    commands(f.rt, 'old-latest');
    const config = f.manager.get('tester');
    const token = locked ? f.rt.beginSessionChange() : null;
    const fault = failNextPublication(t, f);
    let replaced;
    try {
      const nextConfig = { ...config, systemPrompt: 'replacement' };
      replaced = locked ? f.manager.replaceForSessionChange('tester', nextConfig, token)
        : f.manager.replace('tester', nextConfig);
    } finally { fault.restore(); }
    assert.equal(fault.count(), 1);
    assert.equal(replaced, false, 'a failed save must never hand the path to another owner');
    assert.equal(f.manager.instances.get('tester'), f.rt);
    assert.equal(f.manager.get('tester'), config);
    if (token) f.rt.endSessionChange(token);
    held.release();
    assert.equal(await f.rt._sessionLedger.flush(), true);
    assert.equal(f.read().localSessionId, original);
    assert.equal(f.read().commands.items[0].name, 'old-latest');
    assert.equal(f.manager.replace('tester', { ...config, systemPrompt: 'replacement' }), true);
    const next = f.manager.runtime('tester');
    next.newSession();
    const committed = next.localSessionId;
    assert.notEqual(committed, original);
    assert.equal(f.read().localSessionId, committed);
    await f.rt._sessionLedger.flush();
    assert.equal(f.read().localSessionId, committed);
    held.verify();
  });
}

test('replacement refuses failed runner preparation without emitting a successful session change', async t => {
  const f = fixture(t);
  const round = f.rt.send('one round', { source: 'dm' });
  await nextTurn();
  f.proc.say({ type: 'system', subtype: 'init', session_id: 'old-cli' });
  f.proc.say({ type: 'result', session_id: 'old-cli', result: 'done' });
  await round;
  await f.rt._sessionLedger.flush();
  const before = fs.readFileSync(f.rt.sessionFile);
  const changes = [];
  f.rt.on('session', event => changes.push(event));
  const config = f.manager.get('tester');
  const fault = failNextPublication(t, f);
  let replaced;
  try { replaced = f.manager.replace('tester', { ...config, runner: 'pi' }); }
  finally { fault.restore(); }
  assert.equal(fault.count(), 1, 'unchanged stop is followed by the actual runner preparation');
  assert.equal(replaced, false);
  assert.equal(f.manager.instances.get('tester'), f.rt);
  assert.equal(f.manager.get('tester'), config);
  assert.equal(changes.some(event => event.reason === 'runner-change'), false);
  assert.equal(f.rt.sessionId, 'old-cli', 'a refused preparation retains its resumable session');
  assert.equal(f.rt.localSessionId, JSON.parse(before).localSessionId);
  assert.deepEqual(fs.readFileSync(f.rt.sessionFile), before);
});

for (const [name, finish] of [
  ['window stop', f => f.rt.stop()],
  ['backend shutdown', f => f.manager.destroyAll()],
]) {
  test(`${name} synchronously commits the latest daily state before returning`, async t => {
    const f = fixture(t);
    f.rt.ensureLocalSession();
    const held = holdWrite(t, f);
    commands(f.rt, 'first');
    await held.entered;
    commands(f.rt, 'last-before-stop');
    const stopped = finish(f);
    assert.equal(f.read().commands.items[0].name, 'last-before-stop', 'durable at the synchronous boundary');
    held.release();
    await stopped;
    await f.rt._sessionLedger.flush();
    assert.equal(f.read().commands.items[0].name, 'last-before-stop');
  });
}

test('shutdown rejects late background work instead of queuing it on the destroyed runtime', async t => {
  const f = fixture(t);
  const options = { source: 'background', caller: 'wash', showReply: false };
  const accepted = f.rt.send('before shutdown', options);
  assert.ok(f.rt.queue.length > 0 || f.rt.currentJob, 'a live runtime admits the same caller');
  await nextTurn();
  f.proc.say({ type: 'system', subtype: 'init', session_id: 'shutdown-cli' });
  f.proc.say({ type: 'result', session_id: 'shutdown-cli', result: 'done' });
  await accepted;
  await f.manager.destroyAll();
  const before = fs.readFileSync(f.rt.sessionFile);
  const late = f.rt.send('after shutdown', options);
  const rejected = assert.rejects(late, /agent runtime has been destroyed/);
  assert.equal(f.rt.queue.length, 0, 'late work must not enter the stopped queue');
  await rejected;
  assert.equal(f.rt.proc, null);
  assert.deepEqual(fs.readFileSync(f.rt.sessionFile), before);
});

test('unchanged stop performs no disk write while unsaved context is committed once', async t => {
  const f = fixture(t);
  const sync = fs.fsyncSync;
  let flushes = 0;
  t.mock.method(fs, 'fsyncSync', (...args) => { flushes++; return sync(...args); });
  f.rt.stop();
  assert.equal(flushes, 0, 'an untouched fresh window does not create a ledger');
  assert.equal(fs.existsSync(f.rt.sessionFile), false);
  f.rt.ensureLocalSession();
  assert.equal(flushes, 1, 'critical save is the positive control');
  f.rt.stop();
  assert.equal(flushes, 1, 'already saved data is not flushed again');
  f.rt._handleSignal({ type: 'context', tokens: 500, window: 200000, sessionBytes: 1024, final: true });
  assert.equal(flushes, 1, 'readings alone do not write');
  f.rt.stop();
  assert.equal(flushes, 2);
  assert.equal(f.read().contextTokens, 500);
  assert.equal(f.read().sessionBytes, 1024);
  f.rt.stop();
  assert.equal(flushes, 2, 'updatedAt does not make unchanged state dirty');
  assert.equal(f.manager.replace('tester', f.rt.cfg), true);
  f.manager.runtime('tester').stop();
  assert.equal(flushes, 2, 'loaded unchanged state does not cause a shutdown write');
});

test('killing an interrupted daily writer leaves the previous complete ledger readable on restart', async t => {
  const f = fixture(t);
  f.rt.ensureLocalSession();
  const before = fs.readFileSync(f.rt.sessionFile);
  const child = fork(path.join(__dirname, 'fixtures/session-ledger-interrupt.cjs'), [f.root], { silent: true });
  const exited = once(child, 'exit');
  t.after(() => child.kill('SIGKILL'));
  const [message] = await Promise.race([
    once(child, 'message'),
    exited.then(() => { throw new Error('writer exited before the partial write'); }),
  ]);
  assert.deepEqual(message, { partial: true });
  child.kill('SIGKILL');
  await exited;
  assert.deepEqual(fs.readFileSync(f.rt.sessionFile), before);
  const restarted = new (require('../src/lib/session-ledger').SessionLedger)({
    dataDir: f.root, name: 'tester', runner: 'claude',
  });
  assert.equal(restarted.load().changed, false);
  assert.equal(restarted.localSessionId, f.rt.localSessionId);
});

test('failed title retraction preserves daily changes accepted before the failed critical publication', async t => {
  const f = fixture(t);
  f.rt.ensureLocalSession();
  assert.equal(f.rt._sessionLedger.setCurrentTitle('kept title', { messageId: 7 }), true);
  assert.equal(f.rt._saveSession(), true);
  commands(f.rt, 'on-disk');
  assert.equal(await f.rt._sessionLedger.flush(), true);
  const held = holdWrite(t, f);
  commands(f.rt, 'in-flight');
  await held.entered;
  commands(f.rt, 'queued-latest');
  const fault = failNextPublication(t, f);
  try { assert.throws(() => f.rt.clearRetractedTitle([7]), /session title save failed/); }
  finally { fault.restore(); }
  assert.equal(fault.count(), 1);
  assert.equal(f.rt.sessions[0].title, 'kept title');
  held.release();
  assert.equal(await f.rt._sessionLedger.flush(), true);
  assert.equal(f.read().commands.items[0].name, 'queued-latest');
  assert.equal(f.read().sessions[0].title, 'kept title');
  held.verify();
});

test('shutdown reports a failed synchronous barrier even when accepted daily state subsequently lands', async t => {
  const f = fixture(t);
  f.rt.ensureLocalSession();
  commands(f.rt, 'on-disk');
  assert.equal(await f.rt._sessionLedger.flush(), true);
  const held = holdWrite(t, f);
  commands(f.rt, 'in-flight');
  await held.entered;
  commands(f.rt, 'last-before-stop');
  const fault = failNextPublication(t, f);
  const stopped = f.manager.destroyAll();
  fault.restore();
  assert.equal(fault.count(), 1);
  const rejected = assert.rejects(stopped, /session save failed: tester/);
  held.release();
  await rejected;
  assert.equal(f.read().commands.items[0].name, 'last-before-stop');
  assert.equal(await f.rt._sessionLedger.flush(), true);
  assert.equal(f.manager.instances.get('tester'), f.rt);
  held.verify();
  await f.manager.destroyAll();
  assert.equal(f.manager.instances.size, 0);
});

test('shutdown refuses unsaved readings without a daily writer and a later explicit shutdown can commit them', async t => {
  const f = fixture(t);
  f.rt.ensureLocalSession();
  const before = fs.readFileSync(f.rt.sessionFile);
  f.rt._handleSignal({ type: 'context', tokens: 321, window: 200000, sessionBytes: 1024, final: true });
  const fault = failNextPublication(t, f);
  const stopped = f.manager.destroyAll();
  fault.restore();
  assert.equal(fault.count(), 1);
  await assert.rejects(stopped, /session save failed: tester/);
  assert.deepEqual(fs.readFileSync(f.rt.sessionFile), before);
  assert.equal(f.manager.instances.get('tester'), f.rt);
  assert.equal(f.rt.contextTokens, 321);
  await f.manager.destroyAll();
  assert.equal(f.read().contextTokens, 321);
  assert.equal(f.read().sessionBytes, 1024);
  assert.equal(f.manager.instances.size, 0);
});

test('daily write failure preserves the previous JSON, reports failure, and retries at the next save', async t => {
  const f = fixture(t);
  f.rt.ensureLocalSession();
  const before = fs.readFileSync(f.rt.sessionFile);
  const open = fs.promises.open;
  const mocked = t.mock.method(fs.promises, 'open', async (...args) => {
    if (String(args[0]).startsWith(`${f.rt.sessionFile}.tmp-`)) throw Object.assign(new Error('simulated write failure'), { code: 'EIO' });
    return open(...args);
  });
  commands(f.rt, 'failed');
  assert.equal(await f.rt._sessionLedger.flush(), false);
  assert.deepEqual(fs.readFileSync(f.rt.sessionFile), before);
  assert.equal(f.lines.filter(line => /^session save failed:/.test(line.text)).length, 1);
  mocked.mock.restore();
  commands(f.rt, 'recovered');
  assert.equal(await f.rt._sessionLedger.flush(), true);
  assert.equal(f.read().commands.items[0].name, 'recovered');
  assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('session_tester.json.tmp-')), false);
});
