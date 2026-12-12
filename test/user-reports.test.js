'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UserReports, FILE } = require('../src/lib/user-reports');
const { createHomeFailureReporter } = require('../src/lib/wash-failure');

function rig(t, { mainProblem = null, status = {}, held = false, fileSystem = fs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-user-reports-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const windows = new Map([
    ['worker', { id: 'worker', displayName: '前端', workspace: 'front' }],
    ['main', { id: 'main', displayName: '主理鼠', workspace: 'main-space' }],
    ['main-side', { id: 'main-side', displayName: '主理鼠副窗', workspace: 'main-space', side: {} }],
  ]);
  const statuses = { worker: {}, main: status, 'main-side': {} };
  const deliveries = [];
  const manager = {
    get: id => windows.get(id) || null,
    list: () => [...windows.values()],
    status: () => statuses,
    runtime: id => id === 'main' ? { humanReviewHeld: () => held } : null,
    async sendBackgroundMessage(...args) {
      deliveries.push(args);
      args[2]?.onStart?.('test-session');
    },
    emit() {},
  };
  let main = mainProblem
    ? { workspace: mainProblem === 'missing' ? null : 'main-space', window: null, problem: mainProblem, agent: null }
    : { workspace: 'main-space', window: 'main', problem: null, agent: windows.get('main') };
  const mainAgent = { resolve: () => main };
  const pushes = [];
  const phonePush = { notify: async (...args) => { pushes.push(args); return { targets: 2 }; } };
  const logs = [];
  const subject = new UserReports({ dataDir: dir, manager, mainAgent, phonePush,
    logbook: { append: row => logs.push(row) }, randomUUID: (() => { let n = 0; return () => `id-${++n}`; })(), fileSystem });
  return { dir, subject, pushes, logs, statuses, windows, deliveries,
    setMain: value => { main = value; } };
}

test('a quota-held main agent reports the quota reset, not cybersecurity, and persists that reason for the user', async t => {
  const releaseAt = '2026-11-12T04:51:00Z';
  const ctx = rig(t, { held: true, status: { humanReviewHold: { reason: 'quota', releaseAt } } });
  const report = createHomeFailureReporter({
    manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent, userReports: ctx.subject,
  });
  await report('worker', '壳子原话', { caller: 'quota-hold', eventName: '额度用完停到重置' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.pushes.length, 1);
  const reset = new Date(releaseAt).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  assert.ok(ctx.pushes[0][3].includes(`主 agent 额度用完 · ${reset} 重置`));
  assert.equal(ctx.pushes[0][3].includes('网安'), false);
  const reopened = new UserReports({ dataDir: ctx.dir, manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent });
  assert.ok(reopened.list().find(item => item.kind === 'report').body.includes(`主 agent 额度用完 · ${reset} 重置`));
});

test('a repeated once key opens no second user report, push or main-agent delivery', async t => {
  const ctx = rig(t);
  const report = createHomeFailureReporter({
    manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent, userReports: ctx.subject,
  });
  const once = { key: 'quota:codex/:2026-12-12T02:57:10.000Z', until: Date.now() + 60_000 };
  await report('worker', '第一扇', { caller: 'quota-hold', eventName: '额度用完停到重置', once });
  await report('main-side', '第二扇', { caller: 'quota-hold', eventName: '额度用完停到重置', once });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.deliveries.length, 1);
  assert.match(ctx.deliveries[0][1], /第一扇/);
  assert.equal(ctx.pushes.length, 1);
  assert.equal(ctx.subject.list().filter(item => item.kind === 'report').length, 1);
});

test('one open report is keyed by window and caller, while another caller opens another report', async t => {
  const ctx = rig(t);
  const first = ctx.subject.beginFailure({ agent: 'worker', caller: 'wash-failure', eventName: '洗脸失败', message: 'first' });
  const later = ctx.subject.beginFailure({ agent: 'worker', caller: 'wash-failure', eventName: '洗脸失败', message: 'second' });
  const watchdog = ctx.subject.beginFailure({ agent: 'worker', caller: 'gave-up-report', eventName: '卡住了救不回来', message: 'third' });
  await Promise.all([ctx.subject.deliveryStarted(first), ctx.subject.deliveryStarted(watchdog)]);
  assert.equal(first.first, true);
  assert.equal(later.first, false);
  assert.equal(later.id, first.id);
  assert.match(later.message, new RegExp(first.id));
  assert.notEqual(watchdog.id, first.id);
  assert.equal(ctx.pushes.length, 2);
  assert.equal(ctx.subject.list().filter(item => item.kind === 'report').length, 2);
  assert.equal(ctx.subject.list().find(item => item.reportId === first.id).body,
    '洗脸失败，已转接至主理鼠处理');
});

test('App-backend incidents merge by empty window id and caller even if the sender changes', t => {
  const ctx = rig(t);
  const first = ctx.subject.beginFailure({ agent: 'worker', caller: 'backend-stuck', eventName: '后台卡死已重起',
    message: 'first', windowId: null, windowName: 'App 后台' });
  const later = ctx.subject.beginFailure({ agent: 'main-side', caller: 'backend-stuck', eventName: '后台卡死已重起',
    message: 'later', windowId: null, windowName: 'App 后台' });
  assert.equal(later.id, first.id);
  assert.equal(ctx.subject.openReports().length, 1);
});

test('the real failure reporter sends the numbered message first and reports a later delivery failure', async t => {
  const ctx = rig(t);
  const report = createHomeFailureReporter({
    manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent, userReports: ctx.subject,
  });
  await report('worker', '壳子原话', { caller: 'wash-failure', eventName: '洗脸失败' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.deliveries.length, 1);
  assert.match(ctx.deliveries[0][1], /壳子原话[\s\S]*编号 report-/);
  assert.match(ctx.deliveries[0][1], /report_done/);
  assert.equal(ctx.pushes.length, 1);
  await report('worker', '自己也没换成', { caller: 'wash-failure', eventName: '洗脸失败' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.deliveries.length, 2);
  assert.match(ctx.deliveries[1][1], new RegExp(ctx.deliveries[0][1].match(/report-id-\d+/)[0]));
  assert.equal(ctx.pushes.length, 1);

  ctx.subject.manager.sendBackgroundMessage = async () => { throw new Error('collected side did not resume'); };
  await report('worker', '另一件', { caller: 'gave-up-report', eventName: '卡住了救不回来' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.pushes.length, 2);
  assert.equal(ctx.pushes.at(-1)[3].includes('已转接'), false);
  assert.match(ctx.pushes.at(-1)[3], /递话没送进去/);
});

test('delivery is initiated before transfer notice, while immediate failure only pushes direct', async t => {
  const ctx = rig(t);
  const order = [];
  ctx.subject.manager.sendBackgroundMessage = () => { order.push('deliver'); return Promise.resolve(); };
  ctx.subject.phonePush = { notify: async (...args) => { order.push(`push:${args[3]}`); return { targets: 1 }; } };
  const report = createHomeFailureReporter({
    manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent, userReports: ctx.subject,
  });
  await report('worker', 'first', { caller: 'wash', eventName: '洗脸失败' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order.map(item => item.startsWith('push:') ? 'push' : item), ['deliver', 'push']);

  order.length = 0;
  ctx.subject.manager.sendBackgroundMessage = () => { order.push('deliver'); throw new Error('gone'); };
  await report('worker', 'second', { caller: 'watchdog', eventName: '卡住了救不回来' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order.map(item => item.startsWith('push:') ? 'push' : item), ['deliver', 'push']);
  assert.equal(order[1].includes('已转接'), false);
});

test('a phone push failure is logged without blocking main-agent delivery', async t => {
  const ctx = rig(t);
  ctx.subject.phonePush = { notify: async () => { const error = new Error('private path'); error.code = 'EPUSH'; throw error; } };
  const report = createHomeFailureReporter({
    manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent, userReports: ctx.subject,
  });
  await report('worker', '壳子原话', { caller: 'wash-failure', eventName: '洗脸失败' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.deliveries.length, 1);
  assert.match(ctx.logs.at(-1).text, /EPUSH/);
  assert.equal(ctx.logs.at(-1).text.includes('private path'), false);
});

test('a configured home bridge bypasses user records and preserves the old group message', async t => {
  const ctx = rig(t, { mainProblem: 'missing' });
  const posted = [];
  const report = createHomeFailureReporter({
    manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent,
    userReports: { beginFailure: () => assert.fail('home builds do not record generic user reports') },
    homeBridge: {
      config: { mainAgentMention: '主理鼠', humanMention: '用户' },
      async reportGroup(...args) { posted.push(args); },
    },
  });
  ctx.windows.get('worker').workspaceIdentity = { id: 'worker-space' };
  await report('worker', '原来的报告正文', { mentionHuman: true, eventName: '洗脸失败' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(posted, [['worker-space', '@主理鼠 @用户 原来的报告正文', true]]);
  assert.equal(ctx.pushes.length, 0);
});

const settled = async () => { for (let n = 0; n < 10; n++) await new Promise(resolve => setImmediate(resolve)); };

function homeReporter(ctx, { mainAgentMention = null, humanMention = null, reportGroup = async () => {} } = {}) {
  const posted = [];
  const report = createHomeFailureReporter({
    manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent, userReports: ctx.subject,
    homeBridge: { config: { mainAgentMention, humanMention },
      async reportGroup(...args) { posted.push(args); return reportGroup(...args); } },
  });
  ctx.windows.get('worker').workspaceIdentity = { id: 'worker-space' };
  ctx.windows.get('main-side').workspaceIdentity = { id: 'main-space' };
  return { report, posted };
}

const localReports = ctx => ctx.subject.list().filter(item => item.kind === 'report');

test('home bridge: a report with no main agent and nobody to mention becomes a local user report', async t => {
  const ctx = rig(t, { mainProblem: 'missing' });
  const { report, posted } = homeReporter(ctx);
  await report('worker', '没人收的报告', { eventName: '看门狗放弃' });
  await settled();
  assert.deepEqual(posted, []);
  assert.equal(localReports(ctx).length, 1);
  assert.equal(ctx.pushes.length, 1, 'configured phone push follows the local report');
  assert.equal(ctx.deliveries.length, 0);
});

test('home bridge: the main agent skipping its own workspace keeps the report locally', async t => {
  const ctx = rig(t);
  const { report, posted } = homeReporter(ctx, { mainAgentMention: '主理鼠', humanMention: '用户' });
  await report('main-side', '主 agent 自己那块出事', { caller: 'gave-up-report', skipOwn: 'workspace', eventName: '看门狗放弃' });
  await settled();
  assert.deepEqual(posted, []);
  assert.equal(ctx.deliveries.length, 0);
  assert.equal(localReports(ctx).length, 1);
});

test('home bridge: a failed main-agent delivery is kept locally and never delivered a second time', async t => {
  const ctx = rig(t);
  ctx.subject.manager.sendBackgroundMessage = async (...args) => {
    ctx.deliveries.push(args);
    throw Object.assign(new Error('queue closed'), { code: 'QUEUE_CLOSED' });
  };
  const { report, posted } = homeReporter(ctx, { humanMention: '用户' });
  await report('worker', '递不进去的报告', { eventName: '看门狗放弃' });
  await settled();
  assert.deepEqual(posted, []);
  assert.equal(ctx.deliveries.length, 1, 'the main agent is asked once only');
  assert.equal(localReports(ctx).length, 1);
  assert.equal(ctx.pushes.length, 1);
});

test('home bridge: a group post that fails is kept locally', async t => {
  const ctx = rig(t, { mainProblem: 'missing' });
  const { report, posted } = homeReporter(ctx, { mainAgentMention: '主理鼠',
    reportGroup: async () => { throw Object.assign(new Error('bridge down'), { code: 'ECONNREFUSED' }); } });
  await report('worker', '群里没发出去的报告', { eventName: '看门狗放弃' });
  await settled();
  assert.equal(posted.length, 1);
  assert.equal(localReports(ctx).length, 1);
});

test('home bridge: a main-agent turn that started counts as delivered even if that turn fails later', async t => {
  const ctx = rig(t);
  ctx.subject.manager.sendBackgroundMessage = async (...args) => {
    ctx.deliveries.push(args);
    args[2].onStart('main-session');
    throw new Error('the main agent turn failed afterwards');
  };
  const { report } = homeReporter(ctx);
  await report('worker', '主 agent 读到了的报告', { eventName: '看门狗放弃' });
  await settled();
  assert.equal(ctx.deliveries.length, 1);
  assert.equal(localReports(ctx).length, 0);
  assert.equal(ctx.pushes.length, 0);
});

test('home bridge: a report the main agent received or the group got adds no local report', async t => {
  const delivered = rig(t);
  await homeReporter(delivered).report('worker', '主 agent 收到的报告', { eventName: '看门狗放弃' });
  const grouped = rig(t, { mainProblem: 'missing' });
  const { report, posted } = homeReporter(grouped, { mainAgentMention: '主理鼠' });
  await report('worker', '群里收到的报告', { eventName: '看门狗放弃' });
  await settled();
  assert.equal(delivered.deliveries.length, 1);
  assert.equal(posted.length, 1);
  for (const ctx of [delivered, grouped]) {
    assert.equal(localReports(ctx).length, 0);
    assert.equal(ctx.pushes.length, 0);
  }
});

test('reports nobody can close push every time and are closed once pushed', async t => {
  const cases = ['missing', 'invalid', 'unknown_workspace', 'no_window', 'ambiguous'].map(problem => ({
    label: problem, ctx: rig(t, { mainProblem: problem }), window: 'worker', options: { caller: 'failure' },
  }));
  const ownWindow = rig(t);
  ownWindow.setMain({ workspace: 'front', window: 'worker', problem: null, agent: ownWindow.windows.get('worker') });
  cases.push({ label: 'skip own window', ctx: ownWindow, window: 'worker',
    options: { caller: 'wash-failure', skipOwn: 'window' } });
  cases.push({ label: 'skip own workspace', ctx: rig(t), window: 'main-side',
    options: { caller: 'gave-up-report', skipOwn: 'workspace' } });
  for (const { label, ctx, window, options } of cases) {
    const reporter = createHomeFailureReporter({
      manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent, userReports: ctx.subject,
    });
    await reporter(window, 'first', { ...options, eventName: '出了事' });
    await reporter(window, 'later', { ...options, eventName: '出了事' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ctx.deliveries.length, 0, label);
    assert.equal(ctx.pushes.length, 2, label);
    assert.equal(ctx.pushes.some(push => push[3].includes('已转接')), false, label);
    assert.equal(ctx.subject.openReports().length, 0, label);
  }
  for (const { ctx } of cases.slice(0, 5)) assert.match(ctx.pushes[1][3], /请你打开 App 看一下前端/);
});

test('own window still receives the old report unless a skip applies', async t => {
  const own = rig(t);
  own.setMain({ workspace: 'front', window: 'worker', problem: null, agent: own.windows.get('worker') });
  const ownReporter = createHomeFailureReporter({
    manager: own.subject.manager, mainAgent: own.subject.mainAgent, userReports: own.subject,
  });
  await ownReporter('worker', 'x', { eventName: '被判网安风险停下了' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(own.deliveries.length, 1);
  assert.equal(own.deliveries[0][0], 'worker');
  assert.equal(own.pushes.length, 1);
  assert.match(own.pushes[0][3], /主 agent 自己就是出事的窗口/);
  assert.equal(own.pushes[0][3].includes('已转接'), false);
  await ownReporter('worker', 'later', { eventName: '被判网安风险停下了' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(own.deliveries.length, 2);
  assert.equal(own.pushes.length, 1);

  const ownSkip = rig(t);
  ownSkip.setMain({ workspace: 'front', window: 'worker', problem: null, agent: ownSkip.windows.get('worker') });
  const ownSkipReporter = createHomeFailureReporter({
    manager: ownSkip.subject.manager, mainAgent: ownSkip.subject.mainAgent, userReports: ownSkip.subject,
  });
  await ownSkipReporter('worker', 'x', {
    caller: 'wash-failure', eventName: '洗脸失败', skipOwn: 'window',
  });
  await ownSkipReporter('worker', 'later', {
    caller: 'wash-failure', eventName: '洗脸失败', skipOwn: 'window',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ownSkip.deliveries.length, 0);
  assert.equal(ownSkip.pushes.length, 2);
  assert.match(ownSkip.pushes[0][3], /主 agent 自己就是出事的窗口/);
  assert.equal(ownSkip.pushes[0][3].includes('已转接'), false);

  const workspace = rig(t);
  workspace.setMain({ workspace: 'front', window: 'main', problem: null, agent: workspace.windows.get('main') });
  const workspaceReporter = createHomeFailureReporter({
    manager: workspace.subject.manager, mainAgent: workspace.subject.mainAgent, userReports: workspace.subject,
  });
  await workspaceReporter('worker', 'x', {
    caller: 'gave-up-report', eventName: '卡住了救不回来', skipOwn: 'workspace',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workspace.deliveries.length, 0);
  assert.equal(workspace.pushes.length, 1);
  assert.match(workspace.pushes[0][3], /主 agent 自己的工作区出了事/);
  assert.equal(workspace.pushes[0][3].includes('已转接'), false);
  await workspaceReporter('worker', 'later', {
    caller: 'gave-up-report', eventName: '卡住了救不回来', skipOwn: 'workspace',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workspace.deliveries.length, 0);
  assert.equal(workspace.pushes.length, 2);

  const stopped = rig(t, { status: { process: { reason: 'error', at: 'now' } } });
  const stoppedReporter = createHomeFailureReporter({
    manager: stopped.subject.manager, mainAgent: stopped.subject.mainAgent, userReports: stopped.subject,
  });
  await stoppedReporter('worker', 'x', { eventName: '卡住了' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped.deliveries.length, 1);
  assert.match(stopped.pushes[0][3], /主 agent 的进程停着/);
  assert.equal(stopped.pushes[0][3].includes('已转接'), false);
  await stoppedReporter('worker', 'later', { eventName: '卡住了' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped.deliveries.length, 2);
  assert.equal(stopped.pushes.length, 1);
});

test('a side window in the main-agent workspace sends its wash failure to the main window', async t => {
  const ctx = rig(t);
  const reporter = createHomeFailureReporter({
    manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent, userReports: ctx.subject,
  });
  await reporter('main-side', '副窗洗脸没成', { caller: 'wash-failure', eventName: '洗脸失败', skipOwn: 'window' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.deliveries.length, 1);
  assert.equal(ctx.deliveries[0][0], 'main', 'deliverWindow is the main window');
  assert.match(ctx.deliveries[0][1], /副窗洗脸没成/);
  assert.equal(ctx.pushes.length, 1);
  assert.match(ctx.pushes[0][3], /洗脸失败，已转接至主理鼠处理/);

  const stuck = rig(t);
  const stuckReporter = createHomeFailureReporter({
    manager: stuck.subject.manager, mainAgent: stuck.subject.mainAgent, userReports: stuck.subject,
  });
  await stuckReporter('main-side', '副窗卡住了', {
    caller: 'gave-up-report', eventName: '卡住了救不回来', skipOwn: 'workspace',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stuck.deliveries.length, 0, 'a stuck side in the main-agent workspace still skips the main window');
  assert.match(stuck.pushes[0][3], /主 agent 自己的工作区出了事/);
});

test('an App-backend report borrowed from a healthy main window is still transferred', async t => {
  const ctx = rig(t);
  const reporter = createHomeFailureReporter({
    manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent, userReports: ctx.subject,
  });
  await reporter('main', 'backend', {
    caller: 'backend-stuck', eventName: '后台卡死已重起', userWindowId: null, userWindowName: 'App 后台',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.deliveries.length, 1);
  assert.equal(ctx.deliveries[0][0], 'main');
  assert.equal(ctx.pushes.length, 1);
  assert.equal(ctx.pushes[0][3], '后台卡死已重起，已转接至主理鼠处理');
});

test('login, wash and cybersecurity holds are direct notices but retain the delivery target', async t => {
  for (const [status, held, reason] of [
    [{ login: { needed: true } }, false, '需要重新登录'],
    [{ washLocked: true }, false, '正在换窗锁住'],
    [{}, true, '被网安风险停住'],
  ]) {
    const ctx = rig(t, { status, held });
    const reporter = createHomeFailureReporter({
      manager: ctx.subject.manager, mainAgent: ctx.subject.mainAgent, userReports: ctx.subject,
    });
    await reporter('worker', 'x', { eventName: '洗脸失败' });
    await reporter('worker', 'later', { eventName: '洗脸失败' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ctx.deliveries.length, 2);
    assert.equal(ctx.pushes.length, 1);
    assert.match(ctx.pushes[0][3], new RegExp(reason));
  }
});

test('a failed main-agent delivery adds one direct notice for the same report', async t => {
  const ctx = rig(t);
  const report = ctx.subject.beginFailure({ agent: 'worker', caller: 'wash', eventName: '洗脸失败', message: 'x' });
  await ctx.subject.deliveryFailed(report);
  assert.equal(ctx.pushes.length, 1);
  assert.match(ctx.pushes[0][3], /递话没送进去/);
  assert.equal(ctx.pushes[0][3].includes('已转接'), false);
  await ctx.subject.deliveryFailed(report);
  assert.equal(ctx.pushes.length, 1);
});

test('report_done resolves once, persists, and reports desktop and phone delivery counts', async t => {
  const ctx = rig(t);
  const opened = ctx.subject.beginFailure({ agent: 'worker', eventName: '洗脸失败', message: 'x' });
  await ctx.subject.deliveryStarted(opened);
  const done = await ctx.subject.complete(opened.id, '处理-换了脑子-7Q3', false);
  assert.equal(done.status, 200);
  assert.deepEqual(done.delivered, { desktop: 1, phones: 2 });
  assert.equal(done.notification.body, '洗脸失败，主理鼠已处理：处理-换了脑子-7Q3');
  const duplicate = await ctx.subject.complete(opened.id, 'again', false);
  assert.equal(duplicate.status, 409);
  assert.equal(ctx.pushes.length, 2);
  const next = ctx.subject.beginFailure({ agent: 'worker', eventName: '洗脸失败', message: 'again' });
  await ctx.subject.deliveryStarted(next);
  assert.notEqual(next.id, opened.id);
  assert.equal(ctx.pushes.length, 3);

  const reopened = new UserReports({ dataDir: ctx.dir, manager: ctx.subject.manager,
    mainAgent: ctx.subject.mainAgent, phonePush: ctx.subject.phonePush });
  assert.equal((await reopened.complete(opened.id, 'again', false)).status, 409);
});

test('a report opened with no main agent is already closed for a replacement main agent', async t => {
  const ctx = rig(t, { mainProblem: 'missing' });
  const opened = ctx.subject.beginFailure({ agent: 'worker', eventName: '洗脸失败', message: 'x' });
  ctx.windows.delete('worker');
  const replacement = { id: 'new-main', displayName: '新主理鼠', workspace: 'new-main-space' };
  ctx.windows.set(replacement.id, replacement);
  ctx.setMain({ workspace: replacement.workspace, window: replacement.id, problem: null, agent: replacement });
  const done = await ctx.subject.complete(opened.id, '后来修好了', false);
  assert.equal(done.status, 409);
  assert.equal(done.error, '这件事已经标过了');
});

test('with no main agent each repeat is a new pushed report, also after a restart', async t => {
  const ctx = rig(t, { mainProblem: 'missing' });
  const fire = async subject => {
    subject.beginFailure({ agent: 'worker', caller: 'failure', eventName: '出了事', message: 'x' });
    await new Promise(resolve => setImmediate(resolve));
  };
  await fire(ctx.subject);
  await fire(ctx.subject);
  assert.equal(ctx.pushes.length, 2);
  assert.equal(ctx.subject.list().filter(item => item.kind === 'report').length, 2);
  const stored = JSON.parse(fs.readFileSync(path.join(ctx.dir, FILE), 'utf8')).reports;
  assert.deepEqual(stored.map(report => report.state), ['pushed', 'pushed']);
  assert.ok(stored.every(report => report.resolvedAt));
  const reopened = new UserReports({ dataDir: ctx.dir, manager: ctx.subject.manager,
    mainAgent: ctx.subject.mainAgent, phonePush: ctx.subject.phonePush });
  await fire(reopened);
  assert.equal(ctx.pushes.length, 3);
});

test('need_user, validation and unknown ids return their contracted shapes', async t => {
  const ctx = rig(t);
  const opened = ctx.subject.beginFailure({ agent: 'worker', eventName: '洗脸失败', message: 'x' });
  assert.equal((await ctx.subject.complete(opened.id, '', false)).status, 400);
  assert.equal((await ctx.subject.complete(opened.id, 'x'.repeat(201), false)).status, 400);
  assert.equal((await ctx.subject.complete(opened.id, 'x', 'yes')).status, 400);
  const unknown = await ctx.subject.complete('missing', '处理', false);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.open[0].id, opened.id);
  const needed = await ctx.subject.complete(opened.id, '请重新登录', true);
  assert.equal(needed.notification.body, '洗脸失败，主理鼠处理不了，要你：请重新登录');
});

test('records survive restart; corrupt and unwritable files do not stop reporting', async t => {
  const ctx = rig(t);
  const opened = ctx.subject.beginFailure({ agent: 'worker', eventName: '洗脸失败', message: 'x' });
  const reopened = new UserReports({ dataDir: ctx.dir, manager: ctx.subject.manager,
    mainAgent: ctx.subject.mainAgent, phonePush: ctx.subject.phonePush });
  assert.equal((await reopened.complete(opened.id, '修好了', false)).status, 200);

  fs.writeFileSync(path.join(ctx.dir, FILE), '{broken');
  const brokenLogs = [];
  const broken = new UserReports({ dataDir: ctx.dir, manager: ctx.subject.manager,
    mainAgent: ctx.subject.mainAgent, phonePush: ctx.subject.phonePush,
    logbook: { append: row => brokenLogs.push(row) } });
  assert.equal(broken.list().length, 0);
  assert.match(brokenLogs[0].text, /读坏了/);
  broken.beginFailure({ agent: 'worker', eventName: '洗脸失败', message: 'new' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.dir, FILE), 'utf8')).reports.length, 1);
  fs.writeFileSync(path.join(ctx.dir, FILE), JSON.stringify({ version: 1, reports: [], notifications: [null] }));
  const malformedLogs = [];
  const malformed = new UserReports({ dataDir: ctx.dir, manager: ctx.subject.manager,
    mainAgent: ctx.subject.mainAgent, logbook: { append: row => malformedLogs.push(row) } });
  assert.equal(malformed.list().length, 0);
  assert.match(malformedLogs[0].text, /形状不对/);

  const unwritable = rig(t, { fileSystem: {
    readFileSync: () => { const error = new Error('absent'); error.code = 'ENOENT'; throw error; },
    writeFileSync: () => { const error = new Error('read only'); error.code = 'EROFS'; throw error; },
    renameSync: () => {}, unlinkSync: () => {},
  } });
  const report = unwritable.subject.beginFailure({ agent: 'worker', eventName: '洗脸失败', message: 'x' });
  assert.equal(report.deliverWindow, 'main');
  assert.equal(unwritable.subject.openReports().length, 0);
  assert.match(unwritable.logs.at(-1).text, /写不进去/);
});

test('approval notifications left open before restart are closed when runtime has none', () => {
  const ctx = rig({ after() {} });
  ctx.statuses.worker.approvals = [{ requestId: 'one', title: '执行部署命令' }];
  ctx.subject.approvalOpened('worker', ctx.statuses.worker.approvals[0]);
  const id = ctx.subject.list().find(item => item.kind === 'approval').id;
  ctx.statuses.worker.approvals = [];
  const restarted = new UserReports({ dataDir: ctx.dir, manager: ctx.subject.manager,
    mainAgent: ctx.subject.mainAgent, phonePush: ctx.subject.phonePush });
  assert.equal(restarted.list().find(item => item.id === id).closed, true);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('approval notifications keep one id per window, exclude input, revise and close', () => {
  const ctx = rig({ after() {} });
  ctx.statuses.worker.approvals = [{ requestId: 'one', title: '执行部署命令', input: '输入-不该出现-7Q3' }];
  ctx.subject.approvalOpened('worker', ctx.statuses.worker.approvals[0]);
  const first = ctx.subject.list().find(item => item.kind === 'approval');
  assert.equal(first.body, '在等你批准：执行部署命令');
  assert.equal(JSON.stringify(first).includes('输入-不该出现-7Q3'), false);
  assert.equal(ctx.deliveries.length, 0);
  ctx.subject.approvalOpened('worker', { requestId: 'two', title: '发消息' });
  const second = ctx.subject.list().find(item => item.kind === 'approval');
  assert.equal(second.id, first.id);
  assert.equal(second.revision, 2);
  assert.equal(second.body, '在等你批准 2 件');
  ctx.subject.approvalResolved('worker', 'one');
  const remaining = ctx.subject.list().find(item => item.id === first.id);
  assert.equal(remaining.revision, 3);
  assert.equal(remaining.body, '在等你批准：发消息');
  ctx.subject.approvalResolved('worker', 'two');
  const closed = ctx.subject.list().find(item => item.id === first.id);
  assert.equal(closed.closed, true);
  assert.equal(closed.revision, 4);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});
