const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const { GroupHub } = require('../src/lib/group-hub');

const bus = require('../src/lib/event-bus');
const { normalizeAgent } = require('../src/config');
const { buildIdentity } = require('../src/lib/identity');
const { WorkspaceRules } = require('../src/lib/workspace');
const { dispatcherOf } = require('../src/lib/order-state-machine');
const { createOwnerWake } = require('../src/lib/order-hold');
const { createDispatcherNotify } = require('../src/lib/dispatcher-notify');
const { stubFlow } = require('./delivery-flow-stub.cjs');

const mice = new Map([
  ['dispatcher', 'dispatch-mouse'], ['dispatcher-side', 'dispatch-mouse'],
  ['worker', 'worker-mouse'], ['worker-side', 'worker-mouse'],
  ['gate', 'gate-mouse'], ['reviewer', 'reviewer-mouse'],
]);
const known = new Set(mice.keys());
const identity = {
  normalizeAgentId: id => String(id || '').trim(),
  displayNameOf: id => ({ dispatcher: '派单窗', worker: '施工窗', gate: '验收窗' }[id] || id),
  workTargetOf: id => known.has(id) ? { id } : null,
  isKnown: id => known.has(String(id || '').trim()),
  sameMouse: (left, right) => mice.get(String(left)) && mice.get(String(left)) === mice.get(String(right)),
};

function workspace() {
  return { get: id => known.has(id) ? { id } : null, workspaceWindows: () => [], mainWindow: () => null };
}

function copiedFlow(review = 'gate', finish = 'dispatcher') {
  const flow = stubFlow({ review, merge: 'gate', after_merge: 'main' });
  flow.after_merge.workspace = finish;
  return JSON.stringify(flow);
}

function order(status, timeline, fields = {}) {
  return {
    id: fields.id || 'WO-TEST', title: fields.title || '通知合同', status,
    assignee: fields.assignee || 'worker', timeline: JSON.stringify(timeline), delivery_flow: copiedFlow(),
    ...fields,
  };
}

function entry(status, actor, from) {
  return { status, actor, ...(from ? { from } : {}) };
}

function rig() {
  const calls = [];
  const logs = [];
  const notify = createDispatcherNotify({
    identity,
    workspace: workspace(),
    wakeOwner: (...args) => calls.push(args),
    sendNotice: (order, recipient, text, title, actor) => calls.push([recipient, text, title, actor, { orderId: order.id }]),
    say: text => logs.push(text),
  });
  return { notify, calls, logs };
}

function realIdentityRig() {
  const workspaces = [
    { id: 'worker-seat', displayName: '施工位', workDir: '/tmp/worker-seat' },
    { id: 'dispatch-seat', displayName: '派单位', workDir: '/tmp/dispatch-seat' },
    { id: 'orphan-seat', displayName: '无主窗位', workDir: '/tmp/orphan-seat' },
  ];
  const rows = [
    { id: 'worker', displayName: '施工主窗', aliases: ['worker-alias'], workspace: 'worker-seat', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'worker-side', displayName: '施工副窗', aliases: ['worker-side-alias'], workspace: 'worker-seat', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'dispatcher', displayName: '派单窗', aliases: ['dispatcher-alias'], workspace: 'dispatch-seat', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'dispatcher-side', displayName: '派单副窗', workspace: 'dispatch-seat', transport: 'terminal', terminal: { adapter: 'none' }, side: { parent: 'dispatcher' } },
    { id: 'orphan-side', displayName: '无主副窗', workspace: 'orphan-seat', transport: 'terminal', terminal: { adapter: 'none' }, side: { parent: 'gone-main' } },
  ];
  const realIdentity = buildIdentity(rows.map(row => normalizeAgent(row, workspaces)), workspaces);
  const realWorkspace = {
    get: id => rows.find(row => row.id === id) || null,
    workspaceWindows: () => [],
    mainWindow: () => null,
  };
  return { identity: realIdentity, workspace: realWorkspace };
}

test('dispatcherOf only trusts the last draft-to-assigned actor', () => {
  assert.equal(dispatcherOf(order('in_progress', [
    entry('draft', 'creator'), entry('assigned', 'dispatcher', 'draft'),
  ], { created_by: 'creator' })), 'dispatcher');
  assert.equal(dispatcherOf(order('assigned', [
    entry('assigned', 'dispatcher', 'draft'), entry('paused', 'worker', 'assigned'),
    entry('assigned', 'reviewer', 'paused'),
  ])), 'dispatcher');
  assert.equal(dispatcherOf(order('draft', [entry('draft', 'creator')], { created_by: 'creator' })), null);
});

test('each heavy submission calls the dispatcher unless the worker or copied reviewer is the same mouse', () => {
  const first = rig();
  first.notify.afterTransition({
    order: order('submitted', [entry('assigned', 'dispatcher', 'draft'), entry('submitted', 'worker', 'in_progress')]),
    actor: 'worker-side',
  });
  assert.equal(first.calls.length, 1);
  assert.match(first.calls[0][1], /第一次交审/);
  assert.match(first.calls[0][1], /系统叫了 验收窗 验收/);

  const second = rig();
  second.notify.afterTransition({
    order: order('submitted', [
      entry('assigned', 'dispatcher', 'draft'), entry('submitted', 'worker', 'in_progress'),
      entry('in_progress', 'dispatcher', 'auditing'), entry('submitted', 'worker', 'in_progress'),
    ]), actor: 'worker',
  });
  assert.match(second.calls[0][1], /第 2 次交审/);

  for (const [flow, message] of [[null, /验收人不可用/], [copiedFlow('user'), /等用户验收/]]) {
    const h = rig();
    h.notify.afterTransition({
      order: order('submitted', [entry('assigned', 'dispatcher', 'draft'), entry('submitted', 'worker', 'in_progress')], { delivery_flow: flow }),
      actor: 'worker',
    });
    assert.match(h.calls[0][1], message);
  }

  const gate = rig();
  gate.notify.afterTransition({
    order: order('submitted', [entry('assigned', 'gate', 'draft'), entry('submitted', 'worker', 'in_progress')]),
    actor: 'worker',
  });
  assert.equal(gate.calls.length, 0);

  const actor = rig();
  actor.notify.afterTransition({
    order: order('submitted', [entry('assigned', 'worker', 'draft'), entry('submitted', 'worker-side', 'in_progress')]),
    actor: 'worker-side',
  });
  assert.equal(actor.calls.length, 0);
});

test('a real merge calls the copied finisher once with the candidate and next steps', () => {
  for (const status of ['pending_restart', 'closed']) {
    const h = rig();
    h.notify.afterTransition({
      before: order('accepted', [entry('assigned', 'dispatcher', 'draft')]),
      order: order(status, [entry('assigned', 'dispatcher', 'draft')], {
        commit_hash: '123456789abcdef',
      }),
      actor: 'gate',
    });
    assert.equal(h.calls.length, 1, status);
    assert.match(h.calls[0][1], /合了，候选 123456789/);
    assert.match(h.calls[0][1], /thread_log/);
    if (status === 'pending_restart') assert.match(h.calls[0][1], /order_restart_done/);
    else assert.doesNotMatch(h.calls[0][1], /order_restart_done/);
  }

  const withoutCandidate = rig();
  withoutCandidate.notify.afterTransition({
    before: order('accepted', [entry('assigned', 'dispatcher', 'draft')]),
    order: order('closed', [entry('assigned', 'dispatcher', 'draft')]),
    actor: 'gate',
  });
  assert.doesNotMatch(withoutCandidate.calls[0][1], /候选/);

  const cancelled = rig();
  cancelled.notify.afterTransition({
    before: order('accepted', [entry('assigned', 'dispatcher', 'draft')]),
    order: order('closed', [entry('assigned', 'dispatcher', 'draft')]),
    actor: 'gate', isCancellation: true,
  });
  assert.equal(cancelled.calls.length, 0);

  const self = rig();
  self.notify.afterTransition({
    before: order('accepted', [entry('assigned', 'dispatcher', 'draft')]),
    order: order('closed', [entry('assigned', 'dispatcher', 'draft')]),
    actor: 'dispatcher-side',
  });
  assert.equal(self.calls.length, 0);
});

test('a linked merge leaves its notification to the side lifecycle', () => {
  const h = rig();
  h.notify.afterTransition({
    before: order('accepted', [entry('assigned', 'dispatcher', 'draft')]),
    order: order('pending_restart', [entry('assigned', 'dispatcher', 'draft')], { thread: 'line' }),
    actor: 'gate',
  });
  assert.equal(h.calls.length, 0);
});

test('the second and later rejection calls a dispatcher who is not the assignee', () => {
  for (const count of [1, 2, 3, 4]) {
    const h = rig();
    const timeline = [entry('assigned', 'dispatcher', 'draft')];
    for (let n = 0; n < count; n++) timeline.push(entry('rejected', 'gate', 'auditing'));
    h.notify.afterTransition({ order: order('rejected', timeline), actor: 'gate', comment: '第一行意见\n后文' });
    assert.equal(h.calls.length, count >= 2 ? 1 : 0, `rejection ${count}`);
    if (count >= 2) {
      assert.match(h.calls[0][1], new RegExp(`第 ${count} 次`));
      assert.match(h.calls[0][1], /第一行意见/);
      assert.doesNotMatch(h.calls[0][1], /后文/);
    }
  }
  const same = rig();
  same.notify.afterTransition({
    order: order('rejected', [
      entry('assigned', 'worker-side', 'draft'),
      entry('rejected', 'gate', 'auditing'), entry('rejected', 'gate', 'auditing'),
    ]), actor: 'gate', comment: '改',
  });
  assert.equal(same.calls.length, 0);
});

test('unknown or absent dispatchers log once and transition failures never escape', () => {
  const h = rig();
  assert.doesNotThrow(() => h.notify.afterTransition({
    order: order('submitted', [entry('submitted', 'worker', 'in_progress')]),
    actor: 'worker',
  }));
  assert.equal(h.calls.length, 0);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /没有 draft→assigned 派单记录/);

  assert.doesNotThrow(() => h.notify.afterTransition({
    order: order('submitted', [entry('assigned', 'human', 'draft'), entry('submitted', 'worker', 'in_progress')]),
    actor: 'worker',
  }));
  assert.equal(h.calls.length, 0);
  assert.equal(h.logs.length, 2);
  assert.match(h.logs[1], /派单人.*认不出/);

  const broken = createDispatcherNotify({
    identity, workspace: workspace(), wakeOwner: () => { throw new Error('send failed'); }, say: text => h.logs.push(text),
  });
  assert.doesNotThrow(() => broken.afterTransition({
    order: order('submitted', [entry('assigned', 'dispatcher', 'draft'), entry('submitted', 'worker', 'in_progress')]),
    actor: 'worker',
  }));
  assert.match(h.logs.at(-1), /跃迁通知出错/);
});

test('notification comparisons resolve aliases and display names without changing old wake semantics', () => {
  const real = realIdentityRig();
  for (const actor of ['worker', 'worker-alias', '施工主窗', 'worker-side', 'worker-side-alias', '施工副窗']) {
    const calls = [];
    const notify = createDispatcherNotify({
      identity: real.identity,
      workspace: real.workspace,
      wakeOwner: (...args) => calls.push(args),
      say: () => {},
    });
    notify.afterTransition({
      order: order('submitted', [
        entry('assigned', 'worker', 'draft'), entry('submitted', actor, 'in_progress'),
      ], { assignee: 'worker-side' }),
      actor,
    });
    assert.equal(calls.length, 0, actor);
  }

  const sideCalls = [];
  const sideLogs = [];
  const sideNotify = createDispatcherNotify({
    identity: real.identity,
    workspace: real.workspace,
    wakeOwner: (...args) => sideCalls.push(args),
    say: text => sideLogs.push(text),
  });
  sideNotify.afterTransition({
    order: order('submitted', [
      entry('assigned', 'dispatcher-side', 'draft'), entry('submitted', 'worker', 'in_progress'),
    ]),
    actor: 'worker',
  });
  assert.equal(sideCalls.length, 1);
  assert.equal(sideCalls[0][0], 'dispatcher');

  sideNotify.afterTransition({
    order: order('submitted', [
      entry('assigned', 'orphan-side', 'draft'), entry('submitted', 'worker', 'in_progress'),
    ]),
    actor: 'worker',
  });
  assert.equal(sideCalls.length, 1);
  assert.equal(sideLogs.length, 1);
  assert.match(sideLogs[0], /所在工作区没有主窗/);

  const dispatched = [];
  const onDispatch = event => dispatched.push(event);
  bus.on('group:dispatch_mentions', onDispatch);
  try {
    const wakeOwner = createOwnerWake(real.identity);
    wakeOwner('worker', 'alias self', 'x', 'worker-alias');
    wakeOwner('worker', 'display self', 'x', '施工主窗');
    assert.equal(dispatched.length, 0);
    wakeOwner('worker', 'old cross-window behavior', 'x', 'worker-side');
    assert.equal(dispatched.length, 1);
    assert.deepEqual(dispatched[0].to, ['worker']);
  } finally {
    bus.off('group:dispatch_mentions', onDispatch);
  }
});

test('dispatcher side resolution prefers its parent, falls back to one main, and rejects a side parent', () => {
  const workspaces = [
    { id: 'single-seat', displayName: '单主位' },
    { id: 'dual-seat', displayName: '双主位' },
    { id: 'bad-seat', displayName: '坏父位' },
    { id: 'worker-seat', displayName: '施工位' },
  ];
  const raw = [
    { id: 'single-main', workspace: 'single-seat', displayName: '单主窗' },
    { id: 'single-side', workspace: 'single-seat', displayName: '无父副窗', side: {} },
    { id: 'dual-a', workspace: 'dual-seat', displayName: '双主甲' },
    { id: 'dual-b', workspace: 'dual-seat', displayName: '双主乙' },
    { id: 'dual-side', workspace: 'dual-seat', displayName: '有父副窗', side: { parent: 'dual-b' } },
    { id: 'bad-main', workspace: 'bad-seat', displayName: '坏父主窗' },
    { id: 'bad-parent-side', workspace: 'bad-seat', displayName: '父副窗', side: { parent: 'bad-main' } },
    { id: 'bad-side', workspace: 'bad-seat', displayName: '错指副窗', side: { parent: 'bad-parent-side' } },
    { id: 'worker', workspace: 'worker-seat', displayName: '施工窗' },
  ];
  const rows = raw.map(row => normalizeAgent(row, workspaces));
  const realIdentity = buildIdentity(rows, workspaces);
  const realWorkspace = {
    get: id => rows.find(row => row.id === id) || null,
    workspaceWindows: () => [],
    mainWindow: () => null,
  };
  const calls = [];
  const logs = [];
  const notify = createDispatcherNotify({
    identity: realIdentity, workspace: realWorkspace,
    wakeOwner: (...args) => calls.push(args), say: text => logs.push(text),
  });
  const submit = dispatcher => notify.afterTransition({
    order: order('submitted', [
      entry('assigned', dispatcher, 'draft'), entry('submitted', 'worker', 'in_progress'),
    ]),
    actor: 'worker',
  });

  submit('single-side');
  assert.equal(calls.at(-1)[0], 'single-main', 'a parentless side falls back to the unique main');
  submit('dual-side');
  assert.equal(calls.at(-1)[0], 'dual-b', 'an explicit parent wins in a multi-main workspace');
  const before = calls.length;
  submit('bad-side');
  assert.equal(calls.length, before, 'a side parent is never used as the dispatcher target');
  assert.match(logs.at(-1), /所在工作区没有主窗/);
});

test('home mouse dispatcher resolves the bridge main through identity and uses the existing persisted owner wake', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-dispatcher-notify-'));
  const store = open(path.join(dir, 'group.db'));
  const rows = [
    { id: 'member-side', displayName: 'Member side', workspace: null, bridged: true,
      workspaceIdentity: { id: 'member' }, side: { parent: 'member-main' } },
    { id: 'member-main', displayName: 'Member main', workspace: null, bridged: true,
      workspaceIdentity: { id: 'member' } },
    { id: 'worker', displayName: 'Worker', workspace: 'work-seat' },
    { id: 'gate', displayName: 'Reviewer', workspace: 'gate-seat' },
  ];
  const workspaces = [{ id: 'work-seat' }, { id: 'gate-seat' }];
  const realIdentity = buildIdentity(rows, workspaces);
  const realWorkspace = new WorkspaceRules(rows, workspaces);
  const hub = new GroupHub({ store, identity: realIdentity, getManager: () => null, archive: { append() {} } });
  const delivered = [], frames = [], logs = [];
  const onDispatch = event => delivered.push(event);
  bus.on('group:dispatch_mentions', onDispatch);
  hub.addClient({ write: line => frames.push(JSON.parse(line.slice(6))), end() {} });
  t.after(() => {
    bus.off('group:dispatch_mentions', onDispatch);
    hub.detach(); store.close(); fs.rmSync(dir, { recursive: true, force: true });
  });
  const wakeOwner = createOwnerWake(realIdentity);
  const notify = createDispatcherNotify({ identity: realIdentity, workspace: realWorkspace, wakeOwner,
    sendNotice: (order, recipient, text, title, actor, _next, options) => wakeOwner(
      recipient, text, title, actor, { ...options, orderId: order.id }),
    say: text => logs.push(text) });
  notify.afterTransition({ actor: 'worker', order: order('submitted', [
    entry('assigned', 'member', 'draft'), entry('submitted', 'worker', 'in_progress'),
  ], { delivery_flow: copiedFlow('gate', 'member-main') }) });
  notify.afterTransition({ actor: 'gate', before: { status: 'accepted' },
    order: order('pending_restart', [entry('assigned', 'member', 'draft')], { delivery_flow: copiedFlow('gate', 'member-main') }) });
  assert.equal(logs.length, 0);
  assert.equal(delivered.length, 2);
  assert.ok(delivered.every(event => event.caller === 'order:dispatcher-notify'));
  assert.deepEqual(delivered.map(event => event.to), [['member-main'], ['member-main']]);
  const persisted = hub.history({ limit: 10 });
  assert.equal(persisted.length, 2);
  assert.equal(frames.length, 2);
  for (const row of persisted) {
    const metadata = JSON.parse(row.metadata);
    assert.equal(metadata.order_id, 'WO-TEST');
    assert.deepEqual(metadata.to, ['member-main']);
  }
  assert.match(persisted[0].content, /^@Member main 你派的 WO-TEST（通知合同）第一次交审了：Worker 交的，系统叫了 Reviewer 验收。/);
  assert.match(persisted[1].content, /^@Member main WO-TEST（通知合同）合了。/);
  assert.match(persisted[1].content, /thread_log.*order_restart_done/);
});

test('submission wake persists and broadcasts the same order id through the real group hub', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-dispatcher-notify-'));
  const store = open(path.join(dir, 'group.db'));
  const real = realIdentityRig();
  const hub = new GroupHub({ store, identity: real.identity, getManager: () => null, archive: { append() {} } });
  t.after(() => { hub.detach(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const frames = [];
  hub.addClient({ write: line => frames.push(JSON.parse(line.slice(6))), end() {} });
  const notify = createDispatcherNotify({
    ...real, wakeOwner: createOwnerWake(real.identity), say: () => {},
  });
  notify.afterTransition({ actor: 'worker', order: order('submitted', [
    entry('assigned', 'dispatcher', 'draft'), entry('submitted', 'worker', 'in_progress'),
  ]) });
  const persisted = hub.history({ limit: 10 });
  assert.equal(persisted.length, 1);
  assert.match(persisted[0].content, /你派的 WO-TEST.*交审了/);
  assert.equal(JSON.parse(persisted[0].metadata).order_id, 'WO-TEST');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].order_id, 'WO-TEST');
  assert.equal(frames[0].content, persisted[0].content);
});

test('dispatcher transition notifications carry the originating order into the owner wake', () => {
  const h = rig();
  h.notify.afterTransition({ before: { status: 'accepted' }, actor: 'gate',
    order: order('pending_restart', [entry('assigned', 'dispatcher', 'draft')]) });
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][4].orderId, 'WO-TEST');
});

test('backoff groups the owner work by dispatcher and skips self-wake', () => {
  const h = rig();
  h.notify.onBackoff({
    owner: 'worker', previousIntervalMs: 30, baseIntervalMs: 30,
    orders: [
      order('in_progress', [entry('assigned', 'dispatcher', 'draft')], { id: 'WO-A' }),
      order('in_progress', [entry('assigned', 'dispatcher', 'draft')], { id: 'WO-B' }),
      order('in_progress', [entry('assigned', 'reviewer', 'draft')], { id: 'WO-C' }),
      order('in_progress', [entry('assigned', 'worker-side', 'draft')], { id: 'WO-D' }),
    ],
  });
  assert.equal(h.calls.length, 2);
  assert.match(h.calls.find(call => call[0] === 'dispatcher')[1], /WO-A.*WO-B/);
  assert.match(h.calls.find(call => call[0] === 'reviewer')[1], /WO-C/);
  assert.ok(h.calls.every(call => !/WO-D/.test(call[1])));
});

test('backoff calls each dispatcher once only on the first step and caps the full group message at 600 characters', () => {
  const posted = [];
  const dispatched = [];
  const onPost = event => posted.push(event);
  const onDispatch = event => dispatched.push(event);
  bus.on('group:post', onPost);
  bus.on('group:dispatch_mentions', onDispatch);
  try {
    const notify = createDispatcherNotify({
      identity, workspace: workspace(), wakeOwner: createOwnerWake(identity), say: () => {},
    });
    const orders = Array.from({ length: 60 }, (_, index) => order('in_progress', [
      entry('assigned', 'dispatcher', 'draft'),
    ], { id: `WO-${index + 1}`, title: `很长的标题-${index + 1}-${'字'.repeat(50)}` }));
    notify.onBackoff({ owner: 'worker', orders, previousIntervalMs: 30, baseIntervalMs: 30 });
    assert.equal(dispatched.length, 1);
    assert.equal(posted.length, 1);
    assert.equal(Object.hasOwn(dispatched[0], 'orderRef'), false);
    assert.equal(dispatched[0].caller, 'order:dispatcher-notify');
    assert.ok(dispatched[0].content.length <= 600, dispatched[0].content.length);
    assert.match(dispatched[0].content, /等共 60 张/);

    notify.onBackoff({ owner: 'worker', orders, previousIntervalMs: 60, baseIntervalMs: 30 });
    assert.equal(dispatched.length, 1, 'a later backoff step does not call again');
  } finally {
    bus.off('group:post', onPost);
    bus.off('group:dispatch_mentions', onDispatch);
  }
});

test('with a separate reviewer, light and medium submissions leave the dispatcher asleep', () => {
  const HEADER = (tier) => [
    '处理到：无', `档：${tier}`, '仓：mousecrew f0f9823d→1111111', '类型：普通', '修bug：无', '外观：无',
  ].join('\n');
  const submission = (comment) => ({
    order: order('submitted', [entry('assigned', 'dispatcher', 'draft'), entry('submitted', 'worker', 'in_progress')]),
    actor: 'worker', comment,
  });

  for (const tier of ['轻', '中']) {
    const h = rig();
    h.notify.afterTransition(submission(HEADER(tier)));
    assert.equal(h.calls.length, 0, `${tier}档不该叫派单人`);
    assert.match(h.logs.at(-1), new RegExp(`是${tier}档.*不另叫派单人`));
  }

  const heavy = rig();
  heavy.notify.afterTransition(submission(HEADER('重')));
  assert.equal(heavy.calls.length, 1);
  assert.match(heavy.calls[0][1], /你派的 WO-TEST（通知合同）第一次交审了：施工窗 交的，系统叫了 验收窗 验收。/);

  const readable = rig();
  readable.notify.afterTransition(submission(HEADER('重')));
  const noHeader = rig();
  noHeader.notify.afterTransition(submission('随手写了两句，没有抬头'));
  const badTier = rig();
  badTier.notify.afterTransition(submission(HEADER('重档')));
  const missing = rig();
  missing.notify.afterTransition(submission(undefined));
  for (const h of [noHeader, badTier, missing]) {
    assert.equal(h.calls.length, 1, '读不出档要照旧叫');
    assert.equal(h.calls[0][1], readable.calls[0][1], '读不出档时正文和可读时一字不差');
  }

  const second = rig();
  second.notify.afterTransition({
    order: order('submitted', [
      entry('assigned', 'dispatcher', 'draft'), entry('submitted', 'worker', 'in_progress'),
      entry('in_progress', 'dispatcher', 'auditing'), entry('submitted', 'worker', 'in_progress'),
    ]), actor: 'worker', comment: HEADER('轻'),
  });
  assert.equal(second.calls.length, 0, '第二次交审照这次的档判');

  const broken = rig();
  const light = submission(HEADER('轻'));
  broken.notify.afterTransition({ ...light, order: { ...light.order, delivery_flow: null } });
  assert.equal(broken.calls.length, 1);
  assert.match(broken.calls[0][1], /WO-TEST.*验收人不可用/);
  assert.equal(broken.calls[0][4].orderId, 'WO-TEST');
});

test('a companion side notifies the live main window instead of the parent it was opened under', () => {
  const workspaces = [{ id: 'companion', displayName: 'Companion' }, { id: 'desk', displayName: 'Desk' }];
  const rows = [
    { id: 'comp-a', workspace: 'companion', displayName: 'A' },
    { id: 'comp-b', workspace: 'companion', displayName: 'B' },
    { id: 'comp-side', workspace: 'companion', displayName: 'S',
      side: { parent: 'comp-a', branch: 't', parentThread: 't' } },
    { id: 'worker', workspace: 'desk', displayName: 'W' },
  ].map(row => normalizeAgent(row, workspaces));
  const realWorkspace = new WorkspaceRules(rows, workspaces);
  realWorkspace.setCompanionActive({ selected: mains => mains.find(main => main.id === 'comp-b') || null });
  const calls = [];
  const notify = createDispatcherNotify({
    identity: buildIdentity(rows, workspaces), workspace: realWorkspace,
    wakeOwner: (...args) => calls.push(args), say: () => {},
  });
  notify.afterTransition({
    order: order('submitted', [
      entry('assigned', 'comp-side', 'draft'), entry('submitted', 'worker', 'in_progress'),
    ]),
    actor: 'worker',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'comp-b', 'the live main window is woken, not side.parent');
});
