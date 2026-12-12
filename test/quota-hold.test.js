'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const QuotaStore = require('../src/lib/QuotaStore');
const { quotaProfileFor } = require('../src/lib/runners');
const { LogBook } = require('../src/lib/logbook');
const { AgentManager } = require('../src/lib/agent-manager');
const createQuotaHold = require('../src/lib/quota-hold');
const createCybersecurityRiskHold = require('../src/lib/cybersecurity-risk-hold');
const { makeRuntime, cleanup, readyPi, finishPi, prompts } = require('./fixtures/runtime-contract-harness');

const DAY = 86_400_000;
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
const iso = ms => new Date(ms).toISOString();

function rig(t, { runner = 'pi', provider = 'kimi-coding', billing, sample, failure = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-09T00:00:00Z') });
  const made = makeRuntime({ runner, config: { displayName: '工鼠 @ 一号', ...(runner === 'pi' ? {
    pi: { provider, model: 'test', command: [process.execPath], extensions: [], args: [] },
  } : {}) } });
  const quotaStore = new QuotaStore(made.dir);
  let reads = 0;
  let value = sample === undefined ? {
    provider: 'kimi', observedAt: iso(Date.now()),
    windows: [{ minutes: 10080, usedPercent: 100, resetsAt: iso(Date.now() + 3 * DAY) }],
  } : sample;
  const source = { async get() { reads++; if (failure) throw new Error('fake quota read failed'); return value; } };
  const manager = new AgentManager([made.cfg], {
    dataDir: made.dir, quotaStore, kimiQuota: source, codexQuota: source, spawn: made.spawn,
  });
  const logbook = new LogBook(made.dir);
  manager.on('log', row => logbook.recordAgentLog(row));
  const runtime = manager.runtime(made.cfg.id);
  if (billing) runtime.runner.billing = billing;
  const logs = [], reports = [], gaveUp = [];
  manager.on('log', row => { if (row.kind === 'log') logs.push(row.message); });
  manager.on('gave-up', row => gaveUp.push(row));
  const cyber = createCybersecurityRiskHold({ manager, report: (...args) => reports.push(args) });
  const subject = createQuotaHold({ manager, report: (...args) => reports.push(args) });
  t.after(async () => { subject.stop(); cyber.stop(); await manager.destroyAll(); logbook.close(); await cleanup(made); });
  return { ...made, runtime, manager, quotaStore, logbook, logs, reports, gaveUp, subject,
    reads: () => reads, setSample: next => { value = next; },
    async flow(kind = 'retry', extra = {}) {
      manager.emit('flow', { agent: made.cfg.id, kind, turn: true, text: 'any network error, not quota wording', ...extra });
      await flush();
    },
  };
}

test('a retry stops immediately from the fresh weekly snapshot, exposes the hold, and reports the same reset only once', async t => {
  const ctx = rig(t);
  await ctx.flow();
  const releaseAt = iso(Date.now() + 3 * DAY);
  assert.equal(ctx.runtime.humanReviewHeld(), true);
  assert.deepEqual(ctx.manager.status()[ctx.cfg.id].humanReviewHold, { reason: 'quota', releaseAt });
  assert.equal(ctx.reports.length, 1);
  assert.equal(ctx.logbook.query({ q: '额度停窗：' }).entries.length, 1);
  assert.match(ctx.reports[0][1], /^【壳子报的，不是 工鼠 ＠ 一号 自己说的】/);
  assert.match(ctx.reports[0][1], /Kimi 7 天额度用完/);
  assert.match(ctx.reports[0][1], /排着的话都留着，到点自己接着跑；等不了就找人/);
  assert.match(ctx.reports[0][1], /\d{4}.*\d{2}.*\d{2}.*\d{2}:\d{2}/);
  assert.equal(ctx.reports[0][1].includes('@'), false);
  assert.match(ctx.reports[0][1], /等不了就找人。同一个号上别的窗口也一起停到这个时刻，不再一条条报。$/);
  assert.deepEqual(ctx.reports[0][2], { caller: 'quota-hold', eventName: '额度用完停到重置',
    once: { key: `quota:kimi/:${releaseAt}`, until: Date.parse(releaseAt) } });
  for (let i = 0; i < 10; i++) {
    ctx.runtime.releaseHumanReviewHold();
    await ctx.flow(i % 2 ? 'retry' : 'error');
    assert.equal(ctx.runtime.humanReviewHeld(), true);
  }
  assert.equal(ctx.reports.length, 1, 'manual release and another quota verdict do not report the same reset again');
  assert.equal(ctx.reads(), 11);
  const persisted = new QuotaStore(ctx.dir).forWindow(quotaProfileFor(ctx.cfg, ctx.runtime.runner.billing));
  assert.equal(persisted.windows[0].usedPercent, 100);
});

for (const both of [false, true]) {
  test(`the ${both ? 'latest of two exhausted' : '5-hour exhausted, weekly 40%'} window determines release`, async t => {
    const ctx = rig(t);
    const short = iso(Date.now() + 5 * 3_600_000), long = iso(Date.now() + 3 * DAY);
    ctx.setSample({ provider: 'kimi', windows: [
      { minutes: 300, usedPercent: 100, resetsAt: short },
      { minutes: 10080, usedPercent: both ? 100 : 40, resetsAt: long },
    ] });
    await ctx.flow('error');
    assert.equal(ctx.runtime.status().humanReviewHold.releaseAt, both ? long : short);
    assert.match(ctx.reports[0][1], /5 小时/);
    assert.equal(ctx.reports[0][1].includes('7 天'), both);
  });
}

for (const mode of ['99', 'past', 'stale', 'missing', 'failed']) {
  test(`${mode} quota leaves ordinary retry running without a report`, async t => {
    const ctx = rig(t, { failure: mode === 'failed' });
    const snapshot = { provider: 'kimi', observedAt: iso(Date.now() - (mode === 'stale' ? 120001 : 0)),
      windows: [{ minutes: 10080, usedPercent: mode === '99' ? 99 : 100,
        resetsAt: iso(Date.now() + (mode === 'past' ? -1 : 3 * DAY)) }] };
    if (mode === 'failed') ctx.quotaStore.record(snapshot);
    ctx.setSample(mode === 'missing' ? null : snapshot);
    ctx.runtime.start(); readyPi(ctx.procs[0]); await flush();
    await ctx.flow();
    assert.equal(ctx.runtime.humanReviewHeld(), false);
    assert.equal(!!ctx.runtime.proc, true);
    assert.equal(ctx.runtime.status().humanReviewHold, null);
    assert.equal(ctx.reports.length, 0);
    assert.equal(ctx.logs.filter(message => message.startsWith('额度停窗未判：')).length, 1);
    assert.equal(ctx.logbook.query({ q: '额度停窗未判：' }).entries.length, 1);
  });
}

test('the two-minute boundary is accepted, and another provider snapshot cannot hold this window', async t => {
  const ctx = rig(t);
  const snapshot = { provider: 'codex', observedAt: iso(Date.now()), windows: [
    { minutes: 10080, usedPercent: 100, resetsAt: iso(Date.now() + DAY) },
  ] };
  ctx.quotaStore.record(snapshot);
  ctx.setSample(null);
  await ctx.flow();
  assert.equal(ctx.runtime.humanReviewHeld(), false);
  ctx.setSample({ ...snapshot, provider: 'kimi', observedAt: iso(Date.now() - 120000) });
  await ctx.flow();
  assert.equal(ctx.runtime.humanReviewHeld(), true);
});

for (const options of [{ runner: 'claude' }, { provider: 'openai', billing: 'metered' },
  { provider: 'github-copilot', billing: 'subscription' }]) {
  test(`${JSON.stringify(options)} never gets quota-held`, async t => {
    const ctx = rig(t, options);
    await ctx.flow();
    assert.equal(ctx.runtime.humanReviewHeld(), false);
    assert.equal(ctx.reads(), 0);
    assert.equal(ctx.reports.length, 0);
    if (options.provider === 'github-copilot') assert.equal(ctx.logs.filter(message => message.startsWith('额度停窗未判：')).length, 1);
  });
}

test('Codex subscription uses its own snapshot and only in-turn retry/error triggers a read', async t => {
  const ctx = rig(t, { provider: 'openai-codex', sample: { provider: 'codex', windows: [
    { minutes: 300, usedPercent: 100, resetsAt: iso(new Date('2026-11-10T00:00:00Z').getTime()) },
  ] } });
  await ctx.flow('retry', { turn: false });
  await ctx.flow('process-error');
  assert.equal(ctx.reads(), 0);
  await ctx.flow('error');
  assert.equal(ctx.runtime.humanReviewHeld(), true);
  assert.match(ctx.reports[0][1], /Codex 5 小时/);
});

test('stopping an active retry ends that turn once without requeue or start-failure, queues all callers, then resumes in order', async t => {
  const ctx = rig(t);
  const endings = [];
  ctx.manager.on('log', row => { if (row.kind === 'turn-end') endings.push(row); });
  const active = ctx.runtime.send('ACTIVE-ONCE', { source: 'dm', caller: 'dm' }).catch(error => error);
  readyPi(ctx.procs[0]); await flush();
  await ctx.flow();
  const activeResult = await active;
  assert.ok(activeResult instanceof Error);
  assert.equal(endings.length, 1);
  assert.equal(endings[0].outcome, 'process-lost');
  assert.equal(ctx.runtime.state, 'stopped');
  ctx.procs[0].kill(); await flush();
  const opts = [
    { source: 'background', caller: 'home-heartbeat' },
    { source: 'home-group', caller: 'group:bridge' },
    { source: 'background', caller: 'order:dispatch' },
    { source: 'background', caller: 'order:nudge' },
    { source: 'background', caller: 'wake' },
    { source: 'background', caller: 'session:rotate' },
    { source: 'background', caller: 'watchdog-followup' },
    { source: 'background', caller: 'side-window' },
    { source: 'background', caller: 'lifetick' },
  ];
  assert.equal(ctx.runtime.canInterject(opts[1]), false);
  const jobs = opts.map((options, i) => ctx.runtime.send(`QUEUED-${i}`, options));
  await flush();
  assert.equal(ctx.runtime.queue.length, opts.length);
  assert.equal(ctx.procs.length, 1);
  assert.equal(ctx.runtime.proc, null);
  t.mock.timers.tick(3 * DAY);
  await flush();
  assert.equal(ctx.runtime.humanReviewHeld(), false);
  assert.equal(ctx.runtime.status().humanReviewHold, null);
  assert.equal(ctx.procs.length, 2);
  readyPi(ctx.procs[1]); await flush();
  for (let i = 0; i < jobs.length; i++) {
    assert.deepEqual(prompts(ctx.procs[1]), opts.slice(0, i + 1).map((_, n) => `QUEUED-${n}`));
    finishPi(ctx.procs[1]); await jobs[i]; await flush();
  }
  assert.equal(ctx.runtime.queue.length, 0);
  assert.match(prompts(ctx.procs[1]).at(-1), /额度重置了.*先看你的线、手上的单、群里最近的消息/);
  finishPi(ctx.procs[1]); await flush();
  assert.equal(ctx.gaveUp.length, 0);
  assert.deepEqual(prompts(ctx.procs[0]), ['ACTIVE-ONCE']);
});

for (const [mode, wakeCount] of [['finishes normally', 0], ['starts a turn', 1], ['starts with error', 1], ['reports a later error', 1]]) {
  test(`100% quota refresh: ${mode} before the stop`, async t => {
    const ctx = rig(t);
    const wake = t.mock.method(ctx.manager, 'sendBackgroundMessage');
    let finishRead;
    const refresh = ctx.manager.refreshQuotas.bind(ctx.manager);
    const read = t.mock.method(ctx.manager, 'refreshQuotas', async () => {
      await new Promise(resolve => { finishRead = resolve; });
      await refresh();
    });
    let turn;
    const startTurn = async () => {
      turn = ctx.runtime.send('WORKING', { source: 'dm', caller: 'dm' }).catch(error => error);
      readyPi(ctx.procs[0]); await flush();
      assert.ok(ctx.runtime.status().turn);
    };
    if (mode === 'finishes normally') await startTurn();
    else assert.equal(Boolean(ctx.runtime.status().turn), false);
    await ctx.flow(mode === 'starts with error' ? 'error' : 'retry');
    assert.equal(read.mock.callCount(), 1);
    assert.equal(ctx.runtime.humanReviewHeld(), false);
    if (mode === 'finishes normally') {
      finishPi(ctx.procs[0]);
      assert.ok(!((await turn) instanceof Error));
      assert.equal(Boolean(ctx.runtime.status().turn), false);
    } else if (mode === 'starts a turn') await startTurn();
    else if (mode === 'reports a later error') await ctx.flow('error');
    assert.equal(read.mock.callCount(), 1);
    finishRead();
    await flush();
    assert.equal(ctx.runtime.humanReviewHeld(), true);
    if (mode === 'starts a turn') assert.ok((await turn) instanceof Error);
    assert.equal(wake.mock.callCount(), 0);
    t.mock.timers.tick(3 * DAY); await flush();
    assert.equal(ctx.runtime.humanReviewHeld(), false);
    assert.equal(wake.mock.callCount(), wakeCount);
    t.mock.timers.tick(DAY); await flush();
    assert.equal(wake.mock.callCount(), wakeCount);
  });
}

for (const active of [false, true]) {
  test(`an at-line hold stops ${active ? 'a running' : 'an idle'} window once, writes after stopping, and releases at the last reset`, async t => {
    const ctx = rig(t);
    if (active) {
      void ctx.runtime.send('still working', { source: 'dm', caller: 'dm' }).catch(() => {});
      readyPi(ctx.procs[0]); await flush();
    }
    const cfg = ctx.manager.get(ctx.cfg.id), writes = [], wakes = [];
    t.mock.method(ctx.manager, 'startQuotaHandoff', () => {
      writes.push(ctx.runtime.proc);
      return { result: Promise.resolve(active), cancel() {} };
    });
    t.mock.method(ctx.manager, 'sendBackgroundMessage', (...args) => { wakes.push(args); });
    const windows = [{ minutes: 300, usedPercent: 95, resetsAt: iso(Date.now() + DAY) },
      { minutes: 10080, usedPercent: 97, resetsAt: iso(Date.now() + DAY * 2) }];
    const hold = () => ctx.subject.holdAtLine(cfg, { provider: 'kimi' }, windows, 95);
    assert.equal(hold(), true);
    assert.equal(ctx.runtime.humanReviewHeld(), true);
    for (let i = 0; i < 10; i++) assert.equal(hold(), false);
    await flush();
    assert.equal(writes.length, 1);
    assert.ok(!writes[0], 'handoff preparation sees the stopped foreground process');
    assert.equal(ctx.reports.length, 1);
    assert.match(ctx.reports[0][1], active ? /95% 的线，交接已写好/ : /95% 的线，交接没写成/);
    assert.equal(ctx.runtime.status().humanReviewHold.releaseAt, windows[1].resetsAt);
    t.mock.timers.tick(DAY); await flush();
    assert.equal(ctx.runtime.humanReviewHeld(), true);
    assert.equal(wakes.length, 0);
    t.mock.timers.tick(DAY); await flush();
    assert.equal(ctx.runtime.humanReviewHeld(), false);
    assert.equal(wakes.length, Number(active));
    if (active) assert.match(wakes[0][1], /额度重置了.*你的线.*手上的单.*群里最近的消息/);
  });
}

test('the 100% stop releases an idle window without sending a wake', async t => {
  const ctx = rig(t);
  const send = t.mock.method(ctx.manager, 'sendBackgroundMessage');
  await ctx.flow();
  assert.equal(ctx.runtime.humanReviewHeld(), true);
  t.mock.timers.tick(3 * DAY); await flush();
  assert.equal(ctx.runtime.humanReviewHeld(), false);
  assert.equal(send.mock.callCount(), 0);
});

for (const change of ['session:change', 'side:collect', 'agent:removed']) {
  test(`an at-line hold revokes its prewrite and timer on ${change}`, async t => {
    const ctx = rig(t);
    let resolve;
    const result = new Promise(done => { resolve = done; });
    const cancel = t.mock.fn(() => resolve(false));
    t.mock.method(ctx.manager, 'startQuotaHandoff', () => ({ result, cancel }));
    const wake = t.mock.method(ctx.manager, 'sendBackgroundMessage');
    const windows = [{ minutes: 10080, usedPercent: 95, resetsAt: iso(Date.now() + DAY) }];
    const hold = () => ctx.subject.holdAtLine(ctx.manager.get(ctx.cfg.id), { provider: 'kimi' }, windows, 95);
    assert.equal(hold(), true);
    await flush();
    if (change === 'agent:removed') assert.equal(ctx.manager.remove(ctx.cfg.id), true);
    else ctx.manager.emit(change, { agent: ctx.cfg.id, phase: 'start' });
    if (change === 'session:change') assert.equal(hold(), false, 'a later reading at the same reset does not stop the new session');
    t.mock.timers.tick(DAY); await flush();
    if (change !== 'agent:removed') assert.equal(ctx.runtime.humanReviewHeld(), false);
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(wake.mock.callCount(), 0);
    assert.deepEqual(ctx.reports, []);
  });
}

test('an App DM releases a quota hold and is delivered before waiting work', async t => {
  const ctx = rig(t);
  await ctx.flow();
  const queued = ctx.runtime.send('WAITING', { source: 'background', caller: 'home-heartbeat' });
  const human = ctx.runtime.send('HUMAN-FIRST', { source: 'dm', caller: 'dm' });
  await flush();
  readyPi(ctx.procs[0]); await flush();
  assert.deepEqual(prompts(ctx.procs[0]), ['HUMAN-FIRST']);
  finishPi(ctx.procs[0]); await human; await flush();
  assert.deepEqual(prompts(ctx.procs[0]), ['HUMAN-FIRST', 'WAITING']);
  finishPi(ctx.procs[0]); await queued;
  assert.equal(ctx.runtime.status().humanReviewHold, null);
});

test('an App DM releases a 95% hold, then the same reset does not stop the window again', async t => {
  const ctx = rig(t);
  t.mock.method(ctx.manager, 'startQuotaHandoff', () => ({ result: Promise.resolve(true), cancel() {} }));
  const windows = [{ minutes: 10080, usedPercent: 95, resetsAt: iso(Date.now() + DAY) }];
  const hold = () => ctx.subject.holdAtLine(ctx.manager.get(ctx.cfg.id), { provider: 'kimi' }, windows, 95);
  assert.equal(hold(), true);
  await flush();
  assert.match(ctx.reports[0][1], /95% 的线，交接已写好/);
  const queued = ctx.runtime.send('WAITING', { source: 'dm', caller: 'main-window-message' });
  await flush();
  assert.equal(ctx.runtime.humanReviewHeld(), true);
  assert.equal(ctx.procs.length, 0);
  const human = ctx.runtime.send('HUMAN-FIRST', { source: 'dm', caller: 'dm' });
  await flush();
  assert.equal(ctx.runtime.humanReviewHeld(), false);
  assert.equal(ctx.procs.length, 1);
  readyPi(ctx.procs[0]); await flush();
  assert.deepEqual(prompts(ctx.procs[0]), ['HUMAN-FIRST']);
  finishPi(ctx.procs[0]); await human; await flush();
  assert.deepEqual(prompts(ctx.procs[0]), ['HUMAN-FIRST', 'WAITING']);
  assert.equal(hold(), false, 'the same reset must not stop the released window again');
  finishPi(ctx.procs[0]); await queued; await flush();
  assert.equal(ctx.runtime.humanReviewHeld(), false);
  assert.equal(ctx.reports.length, 1);
});

for (const change of ['session', 'collect']) {
  test(`${change} releases the hold and invalidates its old timer`, async t => {
    const ctx = rig(t);
    await ctx.flow();
    const hold = ctx.runtime.status().humanReviewHold;
    ctx.manager.emit(change === 'session' ? 'session:change' : 'side:collect', { agent: ctx.cfg.id, phase: 'start' });
    assert.equal(ctx.runtime.humanReviewHeld(), false);
    const release = t.mock.method(ctx.runtime, 'releaseHumanReviewHold');
    t.mock.timers.tick(3 * DAY); await flush();
    assert.equal(release.mock.callCount(), 0);
    assert.equal(hold.reason, 'quota');
  });
}

test('replacing the runtime leaves the new instance alone and never releases the destroyed instance at the old deadline', async t => {
  const ctx = rig(t);
  await ctx.flow();
  const release = t.mock.method(ctx.runtime, 'releaseHumanReviewHold');
  assert.equal(ctx.manager.replace(ctx.cfg.id, { ...ctx.cfg }), true);
  const replacement = ctx.manager.runtime(ctx.cfg.id);
  assert.notEqual(replacement, ctx.runtime);
  assert.equal(replacement.humanReviewHeld(), false);
  t.mock.timers.tick(3 * DAY); await flush();
  assert.equal(replacement.humanReviewHeld(), false);
  assert.equal(release.mock.callCount(), 0);
});

test('a human-released quota hold followed by cybersecurity remains held at the quota deadline with the original risk report', async t => {
  const ctx = rig(t);
  await ctx.flow();
  ctx.runtime.releaseHumanReviewHold();
  ctx.manager.emit('log', { agent: ctx.cfg.id, kind: 'turn-end', outcome: 'failed',
    message: 'flagged for possible cybersecurity risk' });
  await flush();
  assert.deepEqual(ctx.runtime.status().humanReviewHold, { reason: 'cybersecurity' });
  await ctx.flow();
  assert.equal(ctx.reports.length, 2);
  assert.match(ctx.reports[1][1], /窗口被模型那头的安全检查拦了[\s\S]*原话：flagged for possible cybersecurity risk/);
  t.mock.timers.tick(3 * DAY); await flush();
  assert.equal(ctx.runtime.humanReviewHeld(), true);
  assert.deepEqual(ctx.runtime.status().humanReviewHold, { reason: 'cybersecurity' });
});

test('a backend rebuild loses the memory-only hold and can report the same quota anew', async t => {
  const ctx = rig(t);
  await ctx.flow();
  ctx.manager.destroyAll();
  const manager = new AgentManager([ctx.cfg], ctx.manager.deps);
  t.after(() => manager.destroyAll());
  const reports = [];
  const subject = createQuotaHold({ manager, report: (...args) => reports.push(args) });
  t.after(() => subject.stop());
  assert.equal(manager.status()[ctx.cfg.id].humanReviewHold, null);
  manager.emit('flow', { agent: ctx.cfg.id, kind: 'error', turn: true });
  await flush();
  assert.equal(manager.runtime(ctx.cfg.id).humanReviewHeld(), true);
  assert.equal(reports.length, 1);
});

test('a slow quota refresh coalesces retries and cannot hold a replacement or changed session', async t => {
  const ctx = rig(t);
  let complete;
  ctx.manager.deps.kimiQuota = { get: () => new Promise(resolve => { complete = resolve; }) };
  ctx.manager.emit('flow', { agent: ctx.cfg.id, kind: 'retry', turn: true });
  for (let i = 0; i < 10; i++) ctx.manager.emit('flow', { agent: ctx.cfg.id, kind: 'error', turn: true });
  assert.equal(ctx.reads(), 0);
  ctx.manager.emit('session:change', { agent: ctx.cfg.id });
  complete({ provider: 'kimi', windows: [{ minutes: 300, usedPercent: 100, resetsAt: iso(Date.now() + DAY) }] });
  await flush();
  assert.equal(ctx.runtime.humanReviewHeld(), false);
  assert.equal(ctx.reports.length, 0);
});

test('a Claude quota stop is judged per account: only the windows of the account that ran out stop', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-09T00:00:00Z') });
  const { makeRuntime } = require('./fixtures/runtime-contract-harness');
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'quota-hold-accounts-')), 'claude-accounts', 'account-x');
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(path.dirname(path.dirname(home)), { recursive: true, force: true }));
  const plain = makeRuntime({ config: { id: 'plain' } });
  const named = makeRuntime({ config: { id: 'named', claudeHome: home } });
  const quotaStore = new QuotaStore(plain.dir);
  const manager = new AgentManager([plain.cfg, named.cfg], { dataDir: plain.dir, quotaStore, spawn: plain.spawn });
  const subject = createQuotaHold({ manager, report: () => {} });
  t.after(async () => { subject.stop(); await manager.destroyAll(); await cleanup(plain); await cleanup(named); });
  for (const id of ['plain', 'named']) manager.runtime(id).runner.billing = 'subscription';
  const releaseAt = iso(Date.now() + 3 * DAY);
  const record = (account, percent) => quotaStore.record({ provider: 'claude', ...(account ? { account } : {}),
    windows: [{ minutes: 10080, usedPercent: percent, resetsAt: releaseAt }] });
  record(null, 100); record('account-x', 16);
  const flow = async id => { manager.emit('flow', { agent: id, kind: 'retry', turn: true }); await flush(); };
  await flow('plain');
  assert.equal(manager.runtime('plain').humanReviewHeld(), true);
  await flow('named');
  assert.equal(manager.runtime('named').humanReviewHeld(), false, 'an exhausted default account does not stop the other account');
  manager.runtime('plain').releaseHumanReviewHold();
  t.mock.timers.tick(1000);
  record(null, 16); record('account-x', 100);
  await flow('plain');
  assert.equal(manager.runtime('plain').humanReviewHeld(), false, 'the other account running out does not stop the default one');
  await flow('named');
  assert.equal(manager.runtime('named').humanReviewHeld(), true);
});

test('windows on one account that run out together all stop, but the main agent hears it once per reset', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-09T00:00:00Z') });
  const { createHomeFailureReporter } = require('../src/lib/wash-failure');
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const otherHome = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'quota-hold-once-')), 'account-y');
  fs.mkdirSync(otherHome, { recursive: true });
  t.after(() => fs.rmSync(path.dirname(otherHome), { recursive: true, force: true }));
  const made = ['one', 'two', 'three'].map(id => makeRuntime({ config: { id } }))
    .concat(makeRuntime({ config: { id: 'other', claudeHome: otherHome } }));
  const quotaStore = new QuotaStore(made[0].dir);
  const manager = new AgentManager(made.map(item => item.cfg), { dataDir: made[0].dir, quotaStore, spawn: made[0].spawn });
  const delivered = [], logs = [];
  manager.on('log', row => { if (row.kind === 'log') logs.push(row.message); });
  const report = createHomeFailureReporter({ manager, mainAgent: { resolve: () => ({ window: 'main', workspace: 'main-seat' }) },
    dispatcher: { deliverDirect: async (window, message) => { delivered.push({ window, message }); } } });
  const subject = createQuotaHold({ manager, report });
  t.after(async () => { subject.stop(); await manager.destroyAll(); for (const item of made) await cleanup(item); });
  for (const item of made) manager.runtime(item.cfg.id).runner.billing = 'subscription';
  const record = (resetsAt, account) => quotaStore.record({ provider: 'claude', ...(account ? { account } : {}),
    windows: [{ minutes: 10080, usedPercent: 100, resetsAt }] });
  const flow = async id => { manager.emit('flow', { agent: id, kind: 'retry', turn: true }); await flush(); };
  record(iso(Date.now() + 3 * DAY));
  await flow('one'); await flow('two');
  assert.equal(manager.runtime('one').humanReviewHeld(), true);
  assert.equal(manager.runtime('two').humanReviewHeld(), true);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].window, 'main');
  assert.match(delivered[0].message, /同一个号上别的窗口也一起停到这个时刻，不再一条条报。/);
  assert.equal(logs.filter(message => message.startsWith('same report already delivered, not again: quota:claude/:')).length, 1);
  record(iso(Date.now() + 3 * DAY), 'account-y');
  await flow('other');
  assert.equal(manager.runtime('other').humanReviewHeld(), true);
  assert.equal(delivered.length, 2, 'another account is another report');
  t.mock.timers.tick(1000);
  record(iso(Date.now() + 4 * DAY));
  await flow('three');
  assert.equal(manager.runtime('three').humanReviewHeld(), true);
  assert.equal(delivered.length, 3, 'a different reset time on the same account is reported again');
});

test('a full Fable window does not stop a Claude window whose shared windows have room', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-09T00:00:00Z') });
  const made = makeRuntime({ config: { id: 'fable' } });
  const quotaStore = new QuotaStore(made.dir);
  const manager = new AgentManager([made.cfg], { dataDir: made.dir, quotaStore, spawn: made.spawn });
  const subject = createQuotaHold({ manager, report: () => {} });
  t.after(async () => { subject.stop(); await manager.destroyAll(); await cleanup(made); });
  manager.runtime('fable').runner.billing = 'subscription';
  const releaseAt = iso(Date.now() + 3 * DAY);
  const record = (...windows) => quotaStore.record({ provider: 'claude', windows });
  const flow = async () => { manager.emit('flow', { agent: 'fable', kind: 'retry', turn: true }); await flush(); };
  record({ minutes: 300, usedPercent: 10, resetsAt: iso(Date.now() + DAY / 4) }, { minutes: 10080, usedPercent: 10, resetsAt: releaseAt },
    { minutes: 10080, usedPercent: 100, resetsAt: releaseAt, model: 'fable' });
  await flow();
  assert.equal(manager.runtime('fable').humanReviewHeld(), false, 'a full Fable window alone does not stop the window');
  t.mock.timers.tick(1000);
  record({ minutes: 10080, usedPercent: 100, resetsAt: releaseAt });
  await flow();
  assert.equal(manager.runtime('fable').humanReviewHeld(), true, 'the shared weekly window at 100% still stops it');
});
