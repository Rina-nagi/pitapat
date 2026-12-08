'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeRuntime, fakeProcess, messages, cleanup } = require('./fixtures/runtime-contract-harness');
const { KiroCreditLedger } = require('../src/lib/kiro-credit-ledger');
const acpHomeEnv = require('./fixtures/acp-home-env.cjs');

const flush = () => new Promise(resolve => setImmediate(resolve));

async function rig(t, { model = 'fixture-current', configuredModel = 'fixture-config', deps = {}, openingState = null } = {}) {
  const catalog = [], procs = [], spawns = [], logs = [];
  t.mock.method(require('node:child_process'), 'execFile', (command, args, options, callback) => {
    const child = fakeProcess();
    catalog.push({ command, args, options, callback, child });
    return child;
  });
  const made = makeRuntime({ runner: 'acp', config: {
    env: { OUTER_FIXTURE: 'outside-layer', HOME: '/unused-fixture-home' },
    acp: { provider: 'kiro', ...(configuredModel ? { model: configuredModel } : {}), command: '/fixture/only-kiro',
      env: { HOME: '/fixture/context-home', INNER_FIXTURE: 'inside-layer' } },
  }, deps: { acpQuotas: { kiro: { get: async () => null } }, ...deps, spawn: (command, args, options) => {
    const proc = fakeProcess();
    spawns.push({ command, args, options }); procs.push(proc);
    return proc;
  } } });
  Object.assign(made.cfg.acp.env, acpHomeEnv(path.join(made.dir, 'kiro-home')));
  made.rt.on('log', row => logs.push(row));
  t.after(() => cleanup(made));
  function reply(method, result, proc = made.rt.proc) {
    const request = messages(proc).findLast(row => row.method === method);
    assert.ok(request, method);
    proc.say({ jsonrpc: '2.0', id: request.id, result });
  }
  function ready(currentModel = model) {
    reply('initialize', { protocolVersion: 1 });
    const method = messages(made.rt.proc).findLast(row => ['session/new', 'session/load'].includes(row.method)).method;
    reply(method, { sessionId: 'context-session', ...(currentModel ? {
      models: { currentModelId: currentModel, availableModels: [] },
    } : {}) });
  }
  function metadata(percentage) {
    made.rt.proc.say({ jsonrpc: '2.0', method: '_kiro.dev/metadata', params: {
      sessionId: made.rt.sessionId, contextUsagePercentage: percentage,
      meteringUsage: [{ value: 19, unit: 'credit' }],
    } });
  }
  async function resolve(models = [{ model_id: model || configuredModel, model_name: 'Fixture', context_window_tokens: 123457 }], error = null) {
    const call = catalog.at(-1);
    assert.ok(call, 'the real K1 listModels called the fake native process boundary');
    call.callback(error, JSON.stringify({ models }));
    call.child.emit('close', error ? 1 : 0);
    await made.rt.runner.context.reading;
  }
  function saved() { return JSON.parse(fs.readFileSync(made.rt.sessionFile, 'utf8')); }
  if (openingState) {
    const file = path.join(made.dir, 'opening.txt'); fs.writeFileSync(file, 'drop-fixture-handoff');
    made.rt.newSession(undefined, file, 'wash');
  }
  made.rt.start(); ready(); await flush();
  if (openingState === 'A') { const proc = made.rt.proc; made.rt.stop(); proc.emit('close', 0); }
  if (openingState === 'C') {
    const pending = made.rt.send('still-running'); pending.catch(() => {}); await flush();
    assert.ok(messages(made.rt.proc).some(row => row.method === 'session/prompt'));
  }
  if (openingState === 'D') {
    const done = made.rt.send('completed'); reply('session/prompt', { stopReason: 'end_turn' }); await done;
  }
  await made.rt._sessionLedger.flush();
  return { ...made, procs, spawns, catalog, logs, reply, ready, metadata, resolve, saved };
}

test('表三 metadata × 还没读回来：只记最近一个，账本是null', async t => {
  const r = await rig(t);
  r.metadata(12.19); r.metadata(37.41);
  assert.equal(r.rt.contextTokens, null);
  assert.equal(r.saved().contextTokens, null);
  assert.equal(r.saved().contextWindow, null);
  assert.equal(r.catalog.length, 1);
});

test('表三 清单读回来 × 还没读回来：立即换最近百分比，不独立存盘，停窗带上最新读数', async t => {
  const r = await rig(t), before = r.saved();
  r.metadata(12.19); r.metadata(37.41);
  await r.resolve();
  assert.equal(r.rt.contextTokens, Math.floor(37.41 / 100 * 123457));
  assert.equal(r.rt.contextWindow, 123457);
  await r.rt._sessionLedger.flush();
  assert.deepEqual(r.saved(), before);
  r.rt.stop();
  assert.equal(r.saved().contextTokens, Math.floor(37.41 / 100 * 123457));
  assert.equal(r.saved().contextWindow, 123457);
});

test('表三 metadata × 读回来了：精确乘窗口，轮完只留最后百分比', async t => {
  const r = await rig(t); await r.resolve();
  const turn = r.rt.send('context-fixture');
  r.metadata(37.41); r.metadata(21.73);
  r.reply('session/prompt', { stopReason: 'end_turn' }); await turn;
  await r.rt._sessionLedger.flush();
  assert.equal(r.saved().contextTokens, Math.floor(21.73 / 100 * 123457));
  assert.equal(r.saved().contextWindow, 123457);
  assert.equal(r.saved().sessionMessages, 1);
  assert.equal(r.catalog.length, 1);
  assert.equal(r.logs.some(row => /credit|meteringUsage/.test(row.message || '')), false);
  const credits = new KiroCreditLedger(r.dir);
  const taken = credits.take(r.cfg.id, r.rt.runner);
  assert.equal(taken.credits, 38);
  assert.equal(taken.turns, 2);
  const recorded = JSON.parse(fs.readFileSync(path.join(r.dir, 'kiro-credits.json'), 'utf8'));
  assert.deepEqual(recorded.days.at(-1).windows[r.cfg.id], { credits: 38, turns: 2 });
  assert.equal(credits.take(r.cfg.id, r.rt.runner), null);
});

for (const failure of ['起不来', '没登录', '超时', '型号不在清单', '窗口未知']) {
  test(`表三 清单读不到 × 还没读回来 / ${failure}：null且一条安全日志`, async t => {
    const r = await rig(t);
    r.metadata(33.27);
    if (failure === '型号不在清单') await r.resolve([{ model_id: 'other-model', context_window_tokens: 200000 }]);
    else if (failure === '窗口未知') await r.resolve([{ model_id: 'fixture-current', context_window_tokens: null }]);
    else await r.resolve([], new Error(`PRIVATE-CATALOG-${failure}`));
    r.metadata(41.13); r.metadata(61.19);
    assert.equal(r.saved().contextTokens, null);
    assert.equal(r.saved().contextWindow, null);
    assert.equal(r.logs.filter(row => row.message === 'Kiro 的型号窗口大小读不到，上下文读数暂时不知道。').length, 1);
    assert.equal(JSON.stringify(r.logs).includes('PRIVATE-CATALOG'), false);
    assert.equal(r.catalog.length, 1);
  });
}

test('表三 metadata × 读不到：不拿200000顶，也不制造context数', async t => {
  const r = await rig(t); await r.resolve([]);
  r.metadata(38.17);
  assert.equal(r.rt.contextTokens, null);
  assert.equal(r.saved().contextWindow, null);
});

for (const phase of ['还没读回来', '读回来了', '读不到']) {
  test(`表三 换型号 × ${phase}：新进程只读一次并认新回包型号`, async t => {
    const r = await rig(t);
    if (phase === '读回来了') await r.resolve();
    if (phase === '读不到') await r.resolve([]);
    const old = r.rt.proc;
    r.rt.restart(); old.emit('close', 0);
    r.ready('next-model'); await flush();
    assert.equal(r.catalog.length, 2);
    await r.resolve([{ model_id: 'next-model', context_window_tokens: 318271 }]);
    r.metadata(29.63); r.metadata(32.11);
    assert.equal(r.rt.contextWindow, 318271);
    assert.equal(r.rt.contextTokens, Math.floor(32.11 / 100 * 318271));
    r.rt.stop();
    assert.equal(r.saved().contextWindow, 318271);
    assert.equal(r.saved().contextTokens, Math.floor(32.11 / 100 * 318271));
    assert.equal(r.catalog.length, 2);
  });
}

for (const action of ['Kiro进程没了', '窗口停', 'runtime销毁']) {
  test(`表三 ${action} × 清单子进程在跑 / runtime共享收场边界`,  async t => {
    const r = await rig(t);
    const child = r.catalog[0].child, proc = r.rt.proc;
    assert.equal(child.killed, undefined);
    if (action === '窗口停') r.rt.stop();
    else if (action !== 'Kiro进程没了') r.rt.destroy();
    proc.emit('exit', 0); proc.emit('close', 0);
    assert.equal(child.killed, true);
    await r.rt.runner.context.reading;
    assert.equal(r.logs.some(row => row.message === 'Kiro 的型号窗口大小读不到，上下文读数暂时不知道。'), false);
  });
}

test('清单调用只用同一命令、runtime合成的完整环境和cwd', async t => {
  const r = await rig(t);
  assert.equal(r.catalog[0].command, r.spawns[0].command);
  assert.deepEqual(r.catalog[0].args, ['chat', '--list-models', '--format', 'json']);
  assert.deepEqual(r.catalog[0].options.env, r.spawns[0].options.env);
  assert.equal(r.catalog[0].options.env.HOME, r.cfg.acp.env.HOME);
  assert.equal(r.catalog[0].options.env.OUTER_FIXTURE, undefined);
  assert.equal(r.catalog[0].options.env.INNER_FIXTURE, 'inside-layer');
  assert.equal(r.catalog[0].options.cwd, r.spawns[0].options.cwd);
});

test('没设型号、new回包报haiku：按清单200000而非默认号或配置猜窗口', async t => {
  const r = await rig(t, { model: 'claude-haiku-4.5', configuredModel: null });
  assert.equal(Object.hasOwn(r.cfg.acp, 'model'), false);
  await r.resolve([{ model_id: 'claude-haiku-4.5', context_window_tokens: 200000 }]);
  r.metadata(37.41);
  assert.equal(r.rt.contextWindow, 200000);
  assert.equal(r.rt.contextTokens, 74820);
  r.rt.stop();
  assert.equal(r.saved().contextWindow, 200000);
  assert.equal(r.saved().contextTokens, 74820);
});

test('回包确实不带型号才采用窗口配置', async t => {
  const r = await rig(t, { model: null, configuredModel: 'configured-only' });
  await r.resolve([{ model_id: 'configured-only', context_window_tokens: 318271 }]);
  r.metadata(21.37);
  assert.equal(r.rt.contextTokens, Math.floor(21.37 / 100 * 318271));
  r.rt.stop();
  assert.equal(r.saved().contextTokens, Math.floor(21.37 / 100 * 318271));
});

test('C008门：旧proc晚回的context/log丢掉，新proc信号仍可持久读回', async t => {
  const r = await rig(t);
  const old = r.rt.proc, delivery = r.rt.runner.onSignal;
  r.rt.restart(); old.emit('close', 0); r.ready(); await flush();
  await r.resolve(); r.metadata(21.37);
  const before = r.rt.contextTokens;
  delivery(old, { type: 'context', tokens: 99999, window: 222222, final: true });
  delivery(old, { type: 'log', message: 'OLD-PROC-MUST-NOT-LOG' });
  assert.notEqual(r.rt.proc, old);
  assert.equal(r.rt.contextTokens, before);
  assert.equal(r.logs.some(row => row.message === 'OLD-PROC-MUST-NOT-LOG'), false);
  delivery(r.rt.proc, { type: 'context', tokens: 27182, window: 318271, final: true });
  assert.equal(r.rt.contextTokens, 27182);
  assert.equal(r.rt.contextWindow, 318271);
  r.rt.stop();
  assert.equal(r.saved().contextTokens, 27182);
  assert.equal(r.saved().contextWindow, 318271);
});

test('C008门：destroy开始但proc尚在，loginExpiry.close重入的模拟晚回也不能写日志', async t => {
  let deliver;
  const r = await rig(t, { deps: { loginExpiry: { register: () => ({
    locked: () => false,
    close: () => deliver?.(),
  }) } } });
  const proc = r.rt.proc;
  deliver = () => r.rt.runner.onSignal(proc, { type: 'log', message: 'DESTROYED-MUST-NOT-LOG' });
  r.rt.destroy();
  assert.equal(r.logs.some(row => row.message === 'DESTROYED-MUST-NOT-LOG'), false);
});

for (const column of ['A', 'B', 'C', 'D']) {
  test(`表二 反复崩被丢会话dropAfterRepeatedCrash × ${column}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const r = await rig(t, { openingState: column });
    const opening = r.rt.currentOpeningHandoffFile();
    assert.ok(opening);
    assert.equal(r.saved().sessionMessages, column === 'D' ? 1 : 0);
    if (column === 'A') r.rt.start();
    for (let n = 0; n < 3; n++) {
      r.rt.proc.emit('close', 3);
      if (n < 2) t.mock.timers.tick(2000 * 2 ** n);
    }
    assert.equal(r.rt.currentOpeningHandoffFile(), null);
    assert.equal(r.saved().sessionMessages, 0);
    assert.equal(r.saved().sessionId, null);
    assert.equal(fs.existsSync(opening), true);
    r.rt.destroy(); t.mock.timers.reset();
  });
}
