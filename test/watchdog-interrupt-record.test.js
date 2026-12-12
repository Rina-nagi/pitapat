'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: realTimeout } = require('node:timers');
const { fixture, rows } = require('./acp-handoff-fixture.cjs');
const createWatchdogFollowup = require('../src/lib/watchdog-followup');
const createWatchdogInterrupt = require('../src/lib/watchdog-interrupt');

const INTERRUPTED = '这一轮被打断：最后那条命令 1 分钟没输出，已停掉';
const KILLED = '最后那条命令 1 分钟没输出，窗口已停掉重起';

async function until(check, what) {
  for (let n = 0; n < 500; n++) {
    if (check()) return;
    await new Promise(resolve => realTimeout(resolve, 10));
  }
  assert.fail(what);
}

async function heldTool(t, { ignoreCancel = false } = {}) {
  t.after(() => t.mock.timers.reset());
  const r = fixture(t, { runner: 'acp' });
  await r.warm();
  const followup = createWatchdogFollowup({ manager: r.manager, logger: { warn() {} } });
  t.after(() => followup.stop());
  r.configure({ holdTool: true, ignoreCancel });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const current = r.rt.send('hold', { source: 'group', caller: 'group:bridge' });
  current.catch(() => {});
  await until(() => r.rt.status().activity?.phase === 'tool', 'the real tool must be running');
  return { r, current };
}

const flowTexts = turn => turn.items.filter(item => item.type === 'flow').map(item => item.text);
const heldItem = turn => turn.items.find(item => item.type === 'tool');
const followups = r => r.requests().map(row => row.value.params.prompt.at(-1).text)
  .filter(text => text.startsWith('上一轮被'));

test('ACP：看门狗打断那一轮记成没做完，那一轮里有打断那行，续做照旧排一次', async t => {
  const { r, current } = await heldTool(t);
  const done = [];
  r.manager.on('done', event => { if (event.caller === 'group:bridge') done.push(event); });
  t.mock.timers.tick(60_000);
  const result = await current;
  assert.deepEqual(flowTexts(result.turn), [INTERRUPTED], 'the interrupted turn carries the line');
  assert.equal(result.turn.incomplete, true);
  assert.equal(heldItem(result.turn).status, 'incomplete', 'the stopped command is not recorded as done');
  assert.equal(done[0].turn.incomplete, true, 'the record the history keeps is the same');
  await until(() => followups(r).length === 1 && r.rt.state === 'idle', 'the follow-up must really run once');
  assert.match(followups(r)[0], /^上一轮被打断了：最后那条命令 1 分钟没输出/);
});

test('ACP：她按停那一轮照旧记成完成', async t => {
  const { r, current } = await heldTool(t);
  assert.equal(r.rt.abort().ok, true);
  const result = await current;
  assert.equal(result.interrupted, true);
  assert.equal(result.turn.incomplete, false);
  assert.deepEqual(flowTexts(result.turn), []);
});

test('ACP：不打断的一轮照旧完成', async t => {
  const r = fixture(t, { runner: 'acp' });
  const result = await r.rt.send('plain round', { source: 'group', caller: 'group:bridge' });
  assert.equal(result.turn.incomplete, false);
  assert.deepEqual(flowTexts(result.turn), []);
});

test('ACP：打断后 30 秒没收住再整窗杀，两行都在、记没做完、续做只补一次', async t => {
  const { r, current } = await heldTool(t, { ignoreCancel: true });
  t.mock.timers.tick(60_000);
  await until(() => rows(r.wire).some(row => row.direction === 'in' && row.value.method === 'session/cancel'),
    'the fake agent must have received and ignored the cancel');
  r.configure({ ignoreCancel: false, holdTool: false });
  t.mock.timers.tick(30_000);
  const error = await current.then(() => assert.fail('the stuck turn must fail'), value => value);
  assert.deepEqual(flowTexts(error.turn), [INTERRUPTED, KILLED]);
  assert.equal(error.turn.incomplete, true);
  assert.equal(heldItem(error.turn).status, 'incomplete');
  for (let n = 0; n < 50 && !followups(r).length; n++) {
    t.mock.timers.tick(1000);
    await new Promise(resolve => realTimeout(resolve, 20));
  }
  await until(() => followups(r).length === 1 && r.rt.state === 'idle', 'the restarted window must run the follow-up');
  await new Promise(resolve => realTimeout(resolve, 50));
  assert.equal(followups(r).length, 1, 'one follow-up for the whole incident');
  assert.match(followups(r)[0], /^上一轮被掐断了，最后那条命令 1 分钟没输出/);
});

test('打断那行的分钟数是这扇窗口实际生效的时限', () => {
  const flows = [], kills = [];
  const turn = { opts: { caller: 'dm' } };
  const runtime = Object.assign(new EventEmitter(), {
    name: 'w', cfg: { turnIdleMs: 600_000 }, state: 'busy', proc: {}, _destroyed: false,
    _activeTools: new Map([['tool-1', {}]]), _activeTurn: () => turn, backgroundTaskCount: () => 0,
    abortForWatchdog: () => ({ ok: true }), _emitFlow: flow => flows.push(flow.text),
    _killAndRestart: (_reason, options) => kills.push(options.said),
  });
  const fire = createWatchdogInterrupt(runtime);
  fire(turn);
  fire.disarm();
  assert.deepEqual(flows, ['这一轮被打断：最后那条命令 10 分钟没输出，已停掉']);
  runtime._activeTools.clear();
  fire(turn);
  assert.deepEqual(kills, ['10 分钟没等到模型回话']);
});
