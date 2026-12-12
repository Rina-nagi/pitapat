'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: realTimeout } = require('node:timers');
const { fixture, rows, fs, path } = require('./acp-handoff-fixture.cjs');
const os = require('node:os');
const { open } = require('../src/db');

async function until(check, what, diagnostic = () => null) {
  for (let n = 0; n < 800; n++) {
    if (check()) return;
    await new Promise(resolve => realTimeout(resolve, 10));
  }
  assert.fail(`${what}: ${JSON.stringify(diagnostic())}`);
}

function diagnostic(r) {
  return { status: r.rt.status(), washes: r.washes, logs: r.logs().slice(-12), prompts: r.requests().length };
}

async function live(t, percentage) {
  t.after(() => t.mock.timers.reset());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-cooling-store-'));
  const store = open(path.join(root, 'db.sqlite'));
  const r = fixture(t, { store });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  r.manager.updateConfig('switcher', { ...r.cfg, idleShutdown: false }, false);
  r.configure({ percentage });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  await r.warm();
  await until(() => Number.isFinite(r.rt.status().context.tokens), 'the actual model window and usage must be ready');
  return r;
}

function advance(t, r, ms) {
  r.configure({ now: Date.now() + ms });
  t.mock.timers.tick(ms);
}

const limits = r => rows(r.wire).filter(row => row.direction === 'out'
  && row.value.method === '_kiro.dev/error/rate_limit');
const retries = r => r.flows.filter(flow => flow.kind === 'retry');
const copyPrompts = r => r.requests().filter(row => row.value.params.sessionId !== r.rt.sessionId);

test('冷却没过不预写不自动换，到点原轮结束后自动重判', async t => {
  const r = await live(t, 90);
  const session = r.rt.localSessionId;
  r.configure({ rateLimits: 1, rateLimitQuiet: true });
  const current = r.rt.send('limited original turn', { source: 'group', caller: 'group:bridge' });
  current.catch(() => {});
  await until(() => retries(r).length, 'the original turn must hit the real retry path');
  r.configure({ rateLimits: 0 });
  r.enableAuto(150000);
  await new Promise(resolve => realTimeout(resolve, 30));
  assert.equal(r.handoffs().length, 0);
  assert.equal(r.washes.length, 0);
  assert.equal(r.rt.localSessionId, session);
  advance(t, r, 299999);
  assert.equal(r.handoffs().length, 0);
  advance(t, r, 1);
  await current;
  await until(() => r.washes.some(event => event.phase === 'done'), 'expiry must permit a real automatic wash', () => diagnostic(r));
  assert.notEqual(r.rt.localSessionId, session);
  assert.ok(r.handoffs().length > 0, 'the same observer must see the permitted handoff');
});

test('预写分叉没回过东西：冷却后原交接指令重发，落盘结果真被换窗使用', async t => {
  const r = await live(t, 60);
  r.configure({ rateLimits: 1, rateLimitQuiet: true });
  r.enableAuto(150000);
  await until(() => limits(r).length === 1 && r.rt.runner.cooldown.remaining() === 300000,
    'the actual prewrite refusal must enter the real cooldown');
  const first = copyPrompts(r)[0].value.params;
  assert.match(first.prompt.at(-1).text, /存到/);
  assert.equal(copyPrompts(r).length, 1);
  advance(t, r, 299999);
  assert.equal(copyPrompts(r).length, 1);
  advance(t, r, 1);
  await until(() => r.manager.readyHandoffPrewrite('switcher', r.rt), 'the fork must really finish its file');
  assert.deepEqual(copyPrompts(r)[1].value.params, first);
  const washing = r.wash();
  washing.catch(() => {});
  await until(() => r.washes.some(event => ['done', 'fallback', 'skipped'].includes(event.phase)),
    'the actual wash must reach an ending', () => diagnostic(r));
  const result = await washing;
  assert.equal(result.status, 'done');
  const handoff = fs.readFileSync(r.rt.currentOpeningHandoffFile(), 'utf8');
  assert.ok(handoff.includes(r.marker));
});

test('预写因限流等到原时限，不占尝试；冷却过后同一会话能再分叉成功', async t => {
  const r = await live(t, 60);
  const session = r.rt.localSessionId;
  const failures = [];
  r.manager.on('handoff-prewrite:failure', event => failures.push(event));
  r.configure({ rateLimits: 20, rateLimitQuiet: true });
  r.enableAuto(150000);
  await until(() => limits(r).length === 1 && r.rt.runner.cooldown.remaining() === 300000,
    'the first prewrite refusal must enter the real cooldown');
  advance(t, r, 300000);
  await until(() => limits(r).length === 2 && r.rt.runner.cooldown.remaining() === 600000,
    'the retry must enter the family ten-minute cooldown');
  advance(t, r, 600000);
  r.configure({ rateLimits: 0 });
  await until(() => failures.length, 'the original prewrite stall must actually settle');
  assert.equal(r.entry().autoWashAttempted === true, false);
  assert.equal(r.rt.localSessionId, session);
  await until(() => r.manager.readyHandoffPrewrite('switcher', r.rt), 'the same session must be allowed to prewrite again', () => diagnostic(r));
  const copies = new Set(copyPrompts(r).map(row => row.value.params.sessionId));
  assert.equal(copies.size, 2, 'a new real fork proves the failed attempt was released');
});

test('人点停保留已经写好的预写，但外来轮结束以前不消费', async t => {
  const r = await live(t, 60);
  r.enableAuto(150000);
  await until(() => r.manager.readyHandoffPrewrite('switcher', r.rt), 'the positive prewrite must already be complete');
  assert.equal(r.handoffs().length, 1);
  r.rt.abort();
  await new Promise(resolve => realTimeout(resolve, 30));
  assert.equal(r.manager.readyHandoffPrewrite('switcher', r.rt), true);
  assert.equal(r.washes.length, 0);
  let handoffsAtDone;
  r.manager.on('wash', event => {
    if (event.phase === 'done' && handoffsAtDone === undefined) handoffsAtDone = r.handoffs().length;
  });
  r.configure({ percentage: 90 });
  await r.rt.send('group after completed prewrite stop', { source: 'group', caller: 'group:bridge' });
  await until(() => handoffsAtDone !== undefined, 'the actual external round must permit consumption');
  assert.equal(handoffsAtDone, 1, 'the completed prewrite is used without asking for another handoff');
});

test('自己写交接连续被拒到放弃：权威会话未占已试，冷却后真能自动换', async t => {
  const r = await live(t, 90);
  const session = r.rt.localSessionId;
  r.configure({ rateLimits: 20, rateLimitQuiet: true });
  r.enableAuto(150000);
  const washing = r.wash({ auto: true, timeoutMs: 40 * 60000 });
  for (const [index, minutes] of [5, 10, 10].entries()) {
    await until(() => retries(r).length > index, 'the actual self-written handoff must wait');
    advance(t, r, minutes * 60000);
  }
  const result = await washing;
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'rate_limited');
  assert.equal(r.entry().autoWashAttempted === true, false);
  assert.equal(r.rt.localSessionId, session);
  assert.equal(r.rt.washLocked(), false);
  const original = r.requests().filter(row => row.value.params.sessionId === r.rt.sessionId).slice(1);
  assert.equal(original.length, 4);
  for (const prompt of original.slice(1)) assert.deepEqual(prompt.value.params, original[0].value.params);
  r.configure({ rateLimits: 0, percentage: 8.17 });
  advance(t, r, 600000);
  await until(() => r.washes.some(event => event.phase === 'done'), 'after cooling the original automatic path must really wash', () => diagnostic(r));
  assert.notEqual(r.rt.localSessionId, session);
});
