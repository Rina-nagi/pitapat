'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: realTimeout } = require('node:timers');
const { fixture, fs, path } = require('./acp-handoff-fixture.cjs');
const createModelFailure = require('../src/lib/model-failure');

async function until(check) {
  for (let n = 0; n < 500; n++) {
    if (check()) return;
    await new Promise(resolve => realTimeout(resolve, 10));
  }
  assert.fail('expected ACP turn event did not arrive');
}

async function live(t, settings, options = {}) {
  t.after(() => t.mock.timers.reset());
  const r = fixture(t, options);
  await r.warm();
  r.configure(settings);
  const reports = [], logs = [];
  const reporter = createModelFailure({ manager: r.manager, report: (_id, text) => reports.push(text) });
  r.manager.on('log', event => logs.push(event));
  t.after(() => reporter.stop());
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  return { ...r, reports, logs, firstPrompt: r.requests().length };
}

function run(r, text) {
  const turn = { outcome: null };
  turn.promise = r.rt.send(text, { source: 'group' }).then(result => {
    turn.outcome = result;
    return result;
  }, error => {
    turn.outcome = error;
    throw error;
  });
  turn.promise.catch(() => {});
  return turn;
}

const retries = r => r.flows.filter(flow => flow.kind === 'retry');
const waitLine = ms => `Kiro 限流了，多半是短时间用的点数太多。${new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit', minute: '2-digit',
}).format(new Date(Date.now() + ms))} 自动再试。`;

test('ACP已经回过东西：同一轮同会话接续，不重发原话且队列不丢', async t => {
  const r = await live(t, { rateLimits: 1 });
  const original = 'dispatch notice: finish the existing work';
  const turn = run(r, original);
  await until(() => retries(r).length || turn.outcome);
  assert.equal(retries(r).length, 1, 'rate limit must produce a retry, not finish the turn');
  assert.equal(turn.outcome, null);
  assert.equal(r.rt.state, 'busy');
  assert.equal(r.rt.status().activity.phase, 'retrying');
  assert.equal(retries(r)[0].text, waitLine(300000));
  const job = r.rt.currentJob;
  const queued = run(r, 'next queued message');
  assert.equal(r.rt.queue.length, 1);
  assert.equal(r.requests().length, r.firstPrompt + 1);
  t.mock.timers.tick(299999);
  assert.equal(r.requests().length, r.firstPrompt + 1);
  assert.equal(r.rt.currentJob, job);
  t.mock.timers.tick(1);
  const result = await turn.promise;
  await queued.promise;
  const sent = r.requests().slice(r.firstPrompt).map(row => row.value.params);
  assert.equal(sent.length, 3);
  assert.equal(sent[1].sessionId, sent[0].sessionId);
  assert.notEqual(sent[1].prompt[0].text, original, 'continuation is not the original message');
  assert.match(sent[1].prompt[0].text, /上一轮.*限流.*接着/);
  assert.equal(sent[2].prompt[0].text, 'next queued message');
  assert.equal(fs.readFileSync(path.join(r.work, 'rate-limit-tool.txt'), 'utf8'), 'one tool execution\n');
  assert.match(result.text, /partial before limit/);
  assert.equal(result.turn.items.filter(item => item.type === 'tool').length, 1);
  assert.equal(result.turn.items.some(item => item.kind === 'recovered'), true);
  assert.equal(r.flows.filter(flow => flow.kind === 'recovered').length, 1);
  assert.equal(r.logs.filter(log => log.kind === 'turn-end' && log.outcome === 'finished').length, 2);
  assert.equal(r.reports.length, 0);
  assert.equal(r.rt.state, 'idle');
});

test('ACP连续限流且每次有模型产出：每次等5分，累计30分后只报一次人话失败', async t => {
  const r = await live(t, { rateLimits: 10 });
  const turn = run(r, 'limited throughout');
  for (let index = 0; index < 6; index++) {
    await until(() => retries(r).length > index || turn.outcome);
    assert.equal(retries(r).length, index + 1);
    assert.equal(r.rt.status().activity.maxAttempts, 6);
    t.mock.timers.tick(300000);
  }
  await assert.rejects(turn.promise, error => {
    assert.match(error.message, /Kiro 一直限流，\d{2}:\d{2} 以后再叫它。/);
    assert.equal(error.code, 'rate_limited');
    assert.equal(error.message.includes('Internal error'), false);
    return true;
  });
  await until(() => r.reports.length);
  assert.equal(r.reports.length, 1);
  assert.equal(r.reports[0].includes('Internal error'), false);
  assert.equal(r.requests().length, r.firstPrompt + 7);
  assert.equal(r.rt.state, 'idle');
});

test('默认两道狗：先真实进展25分，再限流等待30分，不超时不换进程', async t => {
  const r = await live(t, { rateLimits: 20, holdRateLimit: true, rateLimitTextOnly: true },
    { turnIdleMs: 600000, turnHardMs: 1800000 });
  const progress = [], dogs = [];
  r.rt.on('delta', event => progress.push(event.text));
  r.rt.on('watchdog', event => dogs.push(event));
  const turn = run(r, 'limited for a long time');
  const proc = r.rt.proc;
  for (let n = 1; n <= 5; n++) {
    r.configure({ activityBeforeLimit: `work-${n}` });
    await until(() => progress.includes(`work-${n}`));
    t.mock.timers.tick(300000);
  }
  r.configure({ holdRateLimit: false });
  for (let index = 0; index < 6; index++) {
    await until(() => retries(r).length > index || turn.outcome);
    assert.equal(retries(r).length, index + 1);
    assert.equal(retries(r)[index].text, waitLine(300000));
    t.mock.timers.tick(300000);
    assert.deepEqual(dogs, []);
    assert.equal(r.rt.proc, proc, 'neither watchdog may replace the process while waiting');
  }
  await assert.rejects(turn.promise, /Kiro 一直限流，\d{2}:\d{2} 以后再叫它。/);
  assert.equal(r.requests().length, r.firstPrompt + 7);
});

test('没回过东西：5、10、10分等待不缩短；下一轮沿家进度等10分，不重置5分', async t => {
  const r = await live(t, { rateLimits: 20, rateLimitQuiet: true }, { turnIdleMs: 60000, turnHardMs: 300000 });
  const dogs = [];
  r.rt.on('watchdog', event => dogs.push(event));
  const proc = r.rt.proc;
  const turn = run(r, 'limited under a short idle watchdog');
  for (const [index, minutes] of [5, 10, 10].entries()) {
    await until(() => retries(r).length > index || turn.outcome);
    assert.equal(retries(r).length, index + 1);
    assert.equal(retries(r)[index].text, waitLine(minutes * 60000));
    t.mock.timers.tick(minutes * 60000);
    assert.deepEqual(dogs, [], `watchdog fired during wait ${index + 1}`);
    assert.equal(r.rt.proc, proc);
  }
  await assert.rejects(turn.promise, /Kiro 一直限流，\d{2}:\d{2} 以后再叫它。/);
  assert.equal(r.rt.proc, proc);
  assert.equal(r.requests().length, r.firstPrompt + 4);
  r.configure({ rateLimits: 0 });
  const next = run(r, 'next round still cooling');
  await until(() => retries(r).length > 3 || next.outcome);
  assert.equal(next.outcome, null);
  assert.equal(retries(r)[3].text, waitLine(600000));
  t.mock.timers.tick(600000);
  assert.equal((await next.promise).text, 'next round still cooling');
});

test('Kiro接续后一直不回话，等待自续的是剩的硬上限而不是满额', async t => {
  const r = await live(t, { rateLimits: 1, rateLimitQuiet: true, holdRateLimit: true },
    { turnIdleMs: 5000, turnHardMs: 2000 });
  const turn = run(r, 'work before limit');
  await until(() => r.requests().length === r.firstPrompt + 1);
  t.mock.timers.tick(1600);
  r.configure({ holdRateLimit: false, silentPrompt: true });
  await until(() => retries(r).length || turn.outcome);
  assert.equal(retries(r).length, 1);
  const proc = r.rt.proc;
  t.mock.timers.tick(300000);
  await until(() => r.requests().length === r.firstPrompt + 2);
  assert.equal(r.rt.proc, proc, 'the hard deadline cannot run during the wait');
  t.mock.timers.tick(399);
  assert.equal(r.rt.proc, proc);
  t.mock.timers.tick(1);
  assert.equal(r.rt.proc, null, 'the 400ms remaining hard budget expires, not a new 2000ms budget');
  await assert.rejects(turn.promise, /no step finished/);
});

test('ACP限流等待中点停，回空闲且不发接续', async t => {
  const r = await live(t, { rateLimits: 1 });
  const turn = run(r, 'stop during backoff');
  await until(() => retries(r).length || turn.outcome);
  assert.equal(retries(r).length, 1);
  assert.equal(r.rt.abort().ok, true);
  assert.equal((await turn.promise).interrupted, true);
  assert.equal(r.rt.state, 'idle');
  t.mock.timers.tick(1800000);
  assert.equal(r.requests().length, r.firstPrompt + 1);
  assert.equal(r.reports.length, 0);
});

test('ACP普通回错没有限流通知，照旧失败不重试', async t => {
  const r = await live(t, { promptError: true });
  const turn = run(r, 'ordinary failure');
  await assert.rejects(turn.promise, /Fixture prompt failed/);
  await until(() => r.reports.length);
  assert.equal(r.reports.length, 1);
  assert.equal(retries(r).length, 0);
  assert.equal(r.requests().length, r.firstPrompt + 1);
  assert.equal(r.rt.state, 'idle');
});
