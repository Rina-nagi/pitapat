'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { normalizeAgent } = require('../src/config');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { fixture, rows, until } = require('./brain-switch-fixture.cjs');

for (const reason of ['quota', 'cybersecurity']) {
  for (const carried of ['continued', 'empty', 'mechanical']) {
    test(`held ${reason} with two waiters: ${carried} preserves objects, order and one reply each`, async t => {
      const f = fixture(t, { runner: carried === 'continued' ? 'pi' : 'claude', content: carried !== 'empty' });
      f.runtime.holdForHumanReview({ reason });
      const starts = [];
      const settlements = [];
      const first = f.runtime.send('queued-first', { source: 'group', onStart: id => starts.push(id) })
        .then(result => { settlements.push('first'); return result; });
      const second = f.runtime.send('queued-second', { source: 'group', onStart: id => starts.push(id) })
        .then(result => { settlements.push('second'); return result; });
      const queued = [...f.runtime.queue];
      let oldEnds = 0;
      f.runtime.on('session-change:end', () => oldEnds++);
      const target = carried === 'continued' ? { runner: 'pi', pi: { provider: 'provider-b', model: 'model-b' } } : f.target;
      const result = await f.service.switchManual('switcher', target);
      assert.equal(result.carried, carried);
      assert.equal(result.reason, carried === 'mechanical' ? 'held' : null);
      const next = f.manager.runtime('switcher');
      for (const job of queued) assert.ok(next.queue.includes(job) || next.currentJob === job);
      assert.equal((await first).text, 'queued-first');
      assert.equal((await second).text, 'queued-second');
      assert.deepEqual(settlements, ['first', 'second']);
      assert.deepEqual(starts, [next.localSessionId, next.localSessionId]);
      assert.notEqual(next, f.runtime);
      assert.equal(oldEnds, 0);
      const openingTexts = ['opening-message.md', 'opening-no-handoff.md']
        .map(name => fs.readFileSync(path.join(__dirname, '..', 'kit', 'seat', name), 'utf8'));
      assert.deepEqual(f.received().map(row => row.text).filter(text => !openingTexts.includes(text)),
        ['queued-first', 'queued-second']);
      assert.equal(next.sessionChangeActive, false);
    });
  }
}

test('timeout kills only the handoff work and moves messages arriving during writing to the target', async t => {
  const f = fixture(t, { mode: 'timeout' });
  await f.runtime.send('warm-up');
  assert.ok(rows(path.join(f.dir, 'pids.jsonl')).length);
  const switching = f.service.switchManual('switcher', f.target, { timeoutMs: 1100 });
  await until(() => f.received().some(row => row.text.includes('存到 ')));
  const first = f.runtime.send('arrived-first', { source: 'group' });
  const second = f.runtime.send('arrived-second', { source: 'group' });
  const result = await switching;
  assert.deepEqual([result.carried, result.reason], ['mechanical', 'timeout']);
  assert.equal((await first).text, 'arrived-first');
  assert.equal((await second).text, 'arrived-second');
  assert.deepEqual(f.received().filter(row => row.text.startsWith('arrived-')).map(row => [row.runner, row.text]),
    [['pi', 'arrived-first'], ['pi', 'arrived-second']]);
  assert.equal(f.events.some(event => event.washFailure), false);
  assert.equal(f.runtime.status().processAlive, false);
});

for (const warmed of [false, true]) {
  test(`quota immediately starts a ${warmed ? 'live idle' : 'sleeping'} window without any external checkpoint`, async t => {
    const f = fixture(t);
    if (warmed) await f.runtime.send('warm-up');
    const done = once(f.manager, 'brain-switch:done');
    assert.deepEqual(f.service.queue('switcher', f.target, { by: 'quota' }), { ok: true, queued: true, memoryOnly: true });
    const [result] = await done;
    assert.deepEqual([result.ok, result.by, result.carried], [true, 'quota', 'handoff']);
    assert.equal(f.events.length, 1);
    assert.equal(f.manager.get('switcher').runner, 'pi');
  });
}

for (const reason of ['cybersecurity', 'a-future-safety-hold']) {
  test(`quota refuses ${reason} synchronously`, t => {
    const f = fixture(t);
    f.runtime.holdForHumanReview({ reason });
    assert.deepEqual(f.service.queue('switcher', f.target, { by: 'quota' }), { ok: false, reason: 'cybersecurity_hold' });
    assert.equal(f.events.length, 0);
    assert.equal(f.received().length, 0);
  });
}

test('quota can immediately replace a quota-held window', async t => {
  const f = fixture(t);
  f.runtime.holdForHumanReview({ reason: 'quota' });
  const done = once(f.manager, 'brain-switch:done');
  assert.equal(f.service.queue('switcher', f.target, { by: 'quota' }).ok, true);
  const [result] = await done;
  assert.deepEqual([result.ok, result.carried, result.reason], [true, 'mechanical', 'held']);
});

test('quota queues during a turn, supersedes only pending work and supports synchronous cancellation', async t => {
  const f = fixture(t);
  const busy = f.runtime.send('BUSY');
  await until(() => f.received().some(row => row.text === 'BUSY'));
  assert.deepEqual(await f.service.switchManual('switcher', f.target), {
    ok: false, status: 409, reason: 'agent_busy', body: { error: 'agent is busy', code: 'agent_busy' },
  });
  assert.equal(f.service.queue('switcher', f.target, { by: 'quota' }).queued, true);
  assert.equal(f.events.length, 0);
  const other = { runner: 'pi', pi: { provider: 'provider-b', model: 'model-b' } };
  assert.equal(f.service.queue('switcher', other, { by: 'quota' }).queued, true);
  assert.deepEqual(f.events.map(event => event.reason), ['superseded']);
  assert.deepEqual(f.service.cancel('switcher'), { ok: true, cancelled: true });
  assert.deepEqual(f.events.map(event => event.reason), ['superseded', 'cancelled']);
  assert.deepEqual(f.service.cancel('switcher'), { ok: true, cancelled: false });
  assert.equal(f.events.length, 2);
  f.runtime.proc.stdin.write(`${JSON.stringify({ type: 'fixture:finish' })}\n`);
  await busy;
  assert.equal(f.manager.get('switcher').runner, 'claude');
});

test('a queued quota request starts on the existing idle checkpoint after the current turn', async t => {
  const f = fixture(t);
  const busy = f.runtime.send('BUSY');
  await until(() => f.received().some(row => row.text === 'BUSY'));
  const done = once(f.manager, 'brain-switch:done');
  assert.equal(f.service.queue('switcher', f.target, { by: 'quota' }).queued, true);
  f.runtime.proc.stdin.write(`${JSON.stringify({ type: 'fixture:finish' })}\n`);
  await busy;
  const [result] = await done;
  assert.deepEqual([result.ok, result.carried], [true, 'handoff']);
});

test('cancel refuses an active request and it still produces its own completion', async t => {
  const f = fixture(t, { mode: 'timeout' });
  await f.runtime.send('warm-up');
  const done = once(f.manager, 'brain-switch:done');
  f.service.queue('switcher', f.target, { by: 'quota', timeoutMs: 1100 });
  assert.deepEqual(f.service.cancel('switcher'), { ok: false, reason: 'running', cancelled: false });
  const [result] = await done;
  assert.equal(result.ok, true);
  assert.equal(f.events.length, 1);
});

test('cancel removes pending behind active, reports running and lets only active finish', async t => {
  const f = fixture(t, { mode: 'timeout' });
  await f.runtime.send('warm-up');
  f.service.queue('switcher', f.target, { by: 'quota', timeoutMs: 1100 });
  const other = { runner: 'pi', pi: { provider: 'provider-b', model: 'model-b' } };
  f.service.queue('switcher', other, { by: 'quota' });
  assert.deepEqual(f.service.cancel('switcher'), { ok: false, reason: 'running', cancelled: true });
  assert.deepEqual(f.events.map(event => event.reason), ['cancelled']);
  const [result] = await once(f.manager, 'brain-switch:done');
  assert.equal(result.ok, true);
  assert.equal(f.manager.get('switcher').pi.model, 'model-a');
  assert.deepEqual(f.events.map(event => event.reason), ['cancelled', 'timeout']);
});

test('manual success cancels the later pending quota request before publishing its own result', async t => {
  const f = fixture(t, { mode: 'timeout' });
  await f.runtime.send('warm-up');
  const manual = f.service.switchManual('switcher', f.target, { timeoutMs: 1100 });
  const other = { runner: 'pi', pi: { provider: 'provider-b', model: 'model-b' } };
  assert.equal(f.service.queue('switcher', other, { by: 'quota' }).queued, true);
  assert.equal((await manual).ok, true);
  assert.deepEqual(f.events.map(event => [event.by, event.reason]), [['quota', 'superseded'], ['manual', 'timeout']]);
  assert.equal(f.manager.status().switcher.lastBrainSwitch.by, 'manual');
});

for (const duringWriting of [false, true]) {
  test(`quota cannot bypass a security hold arriving ${duringWriting ? 'during handoff writing' : 'while pending'}`, async t => {
    const f = fixture(t, { mode: duringWriting ? 'timeout' : 'handoff' });
    const work = f.runtime.send(duringWriting ? 'warm-up' : 'BUSY').catch(error => ({ error }));
    if (duringWriting) await work;
    else await until(() => f.received().some(row => row.text === 'BUSY'));
    const done = once(f.manager, 'brain-switch:done');
    f.service.queue('switcher', f.target, { by: 'quota', timeoutMs: 1100 });
    if (duringWriting) await until(() => f.received().some(row => row.text.includes('存到 ')));
    f.runtime.holdForHumanReview({ reason: 'cybersecurity' });
    const [result] = await done;
    assert.deepEqual([result.ok, result.reason], [false, 'cybersecurity_hold']);
    assert.equal(f.manager.get('switcher').runner, 'claude');
    assert.equal(f.runtime.sessionId, 'old-claude');
    if (!duringWriting) assert.equal((await work).error.message, 'process stopped mid-turn');
  });
}

test('security checkpoint immediately cancels pending quota without taking or discarding a ready prewrite', async t => {
  const f = fixture(t, { prewrite: true });
  await f.runtime.send('warm-up');
  await until(() => f.manager.readyHandoffPrewrite('switcher', f.runtime), f.diagnostic);
  const token = f.runtime.beginSessionChange();
  assert.ok(token);
  assert.equal(f.service.queue('switcher', f.target, { by: 'quota' }).queued, true);
  assert.equal(f.events.length, 0);
  const take = t.mock.method(f.manager, 'takeHandoffPrewrite');
  const discard = t.mock.method(f.manager, 'discardHandoffPrewrite');
  f.runtime.holdForHumanReview({ reason: 'cybersecurity' });
  f.runtime.endSessionChange(token);
  f.service.checkpoint('switcher', f.runtime);
  assert.deepEqual(f.events.map(event => [event.ok, event.reason]), [[false, 'cybersecurity_hold']]);
  assert.deepEqual(f.service.cancel('switcher'), { ok: true, cancelled: false });
  assert.equal(take.mock.callCount(), 0);
  assert.equal(discard.mock.callCount(), 0);
  assert.equal(f.manager.readyHandoffPrewrite('switcher', f.runtime), true);
  assert.equal(f.manager.get('switcher').runner, 'claude');
  assert.equal(f.runtime.sessionId, 'old-claude');
});

test('collect start cancels pending once and a later collect failure does not revive it', async t => {
  const f = fixture(t);
  f.runtime.send('BUSY').catch(() => {});
  await until(() => f.received().some(row => row.text === 'BUSY'));
  f.service.queue('switcher', f.target, { by: 'quota' });
  f.manager.emit('side:collect', { agent: 'switcher', phase: 'start' });
  f.manager.emit('side:collect', { agent: 'switcher', phase: 'failed' });
  assert.deepEqual(f.events.map(event => event.reason), ['collected']);
  assert.deepEqual(f.service.cancel('switcher'), { ok: true, cancelled: false });
});

test('a collected side is refused before even asking for its runtime and its row remains untouched', t => {
  const f = fixture(t, { collected: true });
  const before = fs.readFileSync(path.join(f.dir, 'agents.json'), 'utf8');
  const getRuntime = t.mock.method(f.manager, 'runtime');
  assert.deepEqual(f.service.queue('switcher', f.target, { by: 'quota' }), { ok: false, reason: 'collected' });
  assert.equal(getRuntime.mock.callCount(), 0);
  assert.equal(fs.readFileSync(path.join(f.dir, 'agents.json'), 'utf8'), before);
  assert.equal(f.received().length, 0);
});

test('real manager removal emits once and cancels a pending request behind a wash-locked ordinary job', async t => {
  const f = fixture(t);
  await f.runtime.send('warm-up');
  assert.equal(f.runtime.markWashFailure({ reason: 'prewrite_failed', detail: null,
    at: new Date().toISOString(), current: 10, limit: 20, by: 'tokens' }), true);
  f.runtime.send('held-behind-wash-lock', { source: 'group' }).catch(() => {});
  f.service.queue('switcher', f.target, { by: 'quota' });
  let removed = 0;
  f.manager.on('agent:removed', () => removed++);
  assert.equal(f.manager.remove('switcher'), true);
  assert.equal(removed, 1);
  assert.deepEqual(f.events.map(event => event.reason), ['removed']);
  assert.equal(f.service.lastFor('switcher'), null);
});

test('manager shutdown clears pending and listeners without completion or a roster write', async t => {
  const f = fixture(t);
  f.runtime.send('BUSY').catch(() => {});
  await until(() => f.received().some(row => row.text === 'BUSY'));
  f.service.queue('switcher', f.target, { by: 'quota' });
  const before = fs.readFileSync(path.join(f.dir, 'agents.json'), 'utf8');
  f.manager.destroyAll();
  assert.equal(f.events.length, 0);
  assert.equal(f.manager.listenerCount('agent:removed'), 0);
  assert.equal(f.manager.listenerCount('side:collect'), 0);
  assert.equal(fs.readFileSync(path.join(f.dir, 'agents.json'), 'utf8'), before);
});

for (const kind of ['background', 'session-change']) {
  test(`${kind} work keeps manual busy and quota waits on the original checkpoint`, async t => {
    const f = fixture(t);
    let token;
    if (kind === 'session-change') token = f.runtime.beginSessionChange();
    else {
      await f.runtime.send('warm-up');
      f.runtime.proc.stdin.write(`${JSON.stringify({ type: 'fixture:background',
        tasks: [{ task_id: 'task-a', task_type: 'local_agent' }] })}\n`);
      await until(() => f.runtime.backgroundTaskCount() === 1);
    }
    assert.equal((await f.service.switchManual('switcher', f.target)).reason, 'agent_busy');
    const done = once(f.manager, 'brain-switch:done');
    assert.equal(f.service.queue('switcher', f.target, { by: 'quota' }).queued, true);
    assert.equal(f.events.length, 0);
    if (token) f.runtime.endSessionChange(token);
    else f.runtime.proc.stdin.write(`${JSON.stringify({ type: 'fixture:background', tasks: [] })}\n`);
    assert.equal((await done)[0].ok, true);
  });
}

for (const method of ['adoptSession', 'switchSession']) {
  test(`a post-seat ${method} failure reports none and leaves the new current session empty`, async t => {
    const f = fixture(t);
    const original = AgentRuntime.prototype[method];
    t.mock.method(AgentRuntime.prototype, method, function (...args) {
      if (this.cfg.runner === f.target.runner) return method === 'adoptSession' ? false : { ok: false, reason: 'fixture' };
      return original.apply(this, args);
    });
    const result = await f.service.switchManual('switcher', f.target);
    assert.deepEqual([result.ok, result.carried, result.reason], [true, 'none', method === 'adoptSession' ? 'adopt_failed' : 'switch_failed']);
    assert.equal(f.manager.get('switcher').runner, f.target.runner);
    assert.equal(f.manager.runtime('switcher').sessionId, null);
    assert.equal(f.warnings().filter(row => row.text.includes('brain switch')).length, 1);
  });
}

test('quota admission failures are synchronous and leave no pending work or completion', t => {
  const f = fixture(t, { runner: 'pi' });
  f.manager.add(normalizeAgent({ id: 'remote', transport: 'remote', runner: 'claude' }));
  assert.deepEqual(f.service.queue('missing', f.target, { by: 'quota' }), { ok: false, reason: 'unknown_agent' });
  assert.deepEqual(f.service.queue('remote', f.target, { by: 'quota' }), { ok: false, reason: 'seat_not_local' });
  assert.deepEqual(f.service.queue('switcher', {}, { by: 'quota' }), { ok: false, reason: 'invalid_mouse_config' });
  assert.deepEqual(f.service.queue('switcher', { runner: 'pi', pi: f.runtime.cfg.pi },
    { by: 'quota' }), { ok: false, reason: 'same_brain' });
  assert.deepEqual(f.service.cancel('switcher'), { ok: true, cancelled: false });
  assert.equal(f.events.length, 0);
});

test('manager shutdown during writing prevents a late timeout from changing the roster or publishing done', async t => {
  const f = fixture(t, { mode: 'timeout' });
  await f.runtime.send('warm-up');
  const before = fs.readFileSync(path.join(f.dir, 'agents.json'), 'utf8');
  const switching = f.service.switchManual('switcher', f.target, { timeoutMs: 1100 });
  await until(() => f.received().some(row => row.text.includes('存到 ')));
  f.manager.destroyAll();
  assert.equal((await switching).ok, false);
  assert.equal(f.events.length, 0);
  assert.equal(f.manager.get('switcher').runner, 'claude');
  assert.equal(fs.readFileSync(path.join(f.dir, 'agents.json'), 'utf8'), before);
});
