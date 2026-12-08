const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { crewStatusView } = require('../src/lib/crew-status-view');
const { AgentManager } = require('../src/lib/agent-manager');
const { buildIdentity } = require('../src/lib/identity');
const { WorkspaceRules } = require('../src/lib/workspace');
const { createBridgedRoster } = require('../src/lib/bridged-roster');

const heavy = (over) => ({
  id: 'x', transport: 'local', runner: 'pi', state: 'idle', humanReviewHold: false, modelFailure: null,
  queueLength: 0, processAlive: false, login: { needed: false, detail: 'l'.repeat(300) },
  activity: null, turn: null, process: { reason: 'never-started', at: null }, shell: null,
  sessionId: 's'.repeat(36), localSessionId: 'l'.repeat(36),
  context: { tokens: 123456, limit: 200000, window: 200000, sessionBytes: 9999999 },
  sessionMessages: 400, compactions: 3, speed: { tokensPerSecond: 42 },
  lastRotate: { requestedAt: '2026-11-23T00:00:00.000Z', from: 'a'.repeat(36), forced: false },
  rotationStatus: null, rotationWaitMs: null, rotateQueued: false, washLocked: false, washFailure: null,
  backgroundTasksActive: 0, approvals: [], stats: { turns: 900, tokensIn: 1e9, byTool: { Bash: 400, Read: 300 } },
  quota: { profile: 'q'.repeat(40), windows: [{ used: 1, limit: 2, resetsAt: '2026-11-23T05:00:00.000Z' }] },
  autoWash: { enabled: true, at: 0.8 }, lastBrainSwitch: null, avatarRevision: 'r'.repeat(40), ...over,
});
const ok = (data) => ({ ok: true, data });
const managerOf = (configs) => ({ list: () => configs });

test('collected side windows stay off the board; live sides and mains say who they are', () => {
  const configs = [
    { id: 'main-a', displayName: '示例甲', workspace: 'sample-a' },
    { id: 'side-live', displayName: '示例甲', workspace: 'sample-a', side: { parentThread: '线', branch: '示例甲 · 线', collected: false } },
    { id: 'side-gone', displayName: '示例甲', workspace: 'sample-a', side: { parentThread: '旧线', branch: '示例甲 · 旧线', collected: true } },
  ];
  const view = crewStatusView(ok({
    'main-a': heavy(), 'side-live': heavy({ state: 'busy' }), 'side-gone': heavy(),
  }), managerOf(configs));
  assert.deepEqual(Object.keys(view.data), ['main-a', 'side-live']);
  assert.equal(view.data['main-a'].displayName, '示例甲');
  assert.equal(view.data['main-a'].workspace, 'sample-a');
  assert.equal('branch' in view.data['main-a'], false);
  assert.equal('thread' in view.data['main-a'], false);
  assert.equal(view.data['side-live'].thread, '线');
  assert.equal(view.data['side-live'].branch, '示例甲 · 线');
  assert.equal(view.data['side-live'].state, 'busy');
});

test('a side window another device pushed over the bridge keeps its mouse and its thread; the branch it never reported stays absent', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-status-view-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manager = new AgentManager([], { dataDir: dir });
  const bridged = createBridgedRoster({
    manager, identity: buildIdentity(manager.list(), () => []), workspace: new WorkspaceRules(manager.list(), () => []),
    deviceNameForKey: () => null,
  });
  t.after(() => bridged.detach());
  const live = { id: 'mouseb-s1234abc', mouse: 'mouseb', name: 'B鼠 · 实验线', kind: 'side', thread: '实验线', collected: false };
  const gone = { id: 'mouseb-s5678def', mouse: 'mouseb', name: 'B鼠 · 旧线', kind: 'side', thread: '旧线', collected: true };
  assert.deepEqual(bridged.applyPush('dev-a', [live, gone]).accepted, [live.id, gone.id]);
  const { data } = crewStatusView(ok({ [live.id]: heavy(), [gone.id]: heavy() }), manager);
  assert.deepEqual(Object.keys(data), [live.id]);
  assert.equal(data[live.id].workspace, 'mouseb');
  assert.equal(data[live.id].thread, '实验线');
  assert.equal('branch' in data[live.id], false);
});

test('a window keeps what says what it is doing and drops the counters the board draws', () => {
  const activity = { phase: 'tool', since: '2026-11-23T02:00:00.000Z', tool: 'Bash' };
  const turn = { startedAt: '2026-11-23T01:59:00.000Z', lastActivityAt: '2026-11-23T02:00:00.000Z' };
  const failure = { code: 'model_unavailable', message: 'the model is gone' };
  const { data } = crewStatusView(ok({
    w: heavy({ state: 'busy', activity, turn, queueLength: 2, backgroundTasksActive: 1, modelFailure: failure,
      approvals: [{ id: 'a1', tool: 'Bash', input: 'x'.repeat(2000) }, { id: 'a2' }] }),
  }), managerOf([{ id: 'w', workspace: 'ws' }]));
  assert.deepEqual(data.w, {
    workspace: 'ws', state: 'busy', activity, turn, process: { reason: 'never-started', at: null },
    queueLength: 2, backgroundTasksActive: 1, modelFailure: failure, approvals: 2,
  });
});

const home = (collected, live = 26) => {
  const window = (kind, i) => ({
    id: `${kind}-${i}-${'i'.repeat(20)}`, displayName: '一只名字有点长的鼠鼠', workspace: `workspace-${i % 8}`,
    side: { branch: `鼠鼠 · 壳子 · 第 ${i} 条很长很长的线的名字`, collected: kind === 'collected' },
  });
  const configs = [
    ...Array.from({ length: live }, (_, i) => window('live', i)),
    ...Array.from({ length: collected }, (_, i) => window('collected', i)),
  ];
  const rows = Object.fromEntries(configs.map(cfg => [cfg.id, heavy({ id: cfg.id })]));
  return { rows, manager: managerOf(configs) };
};

test('a home of 377 windows, 351 of them collected sides, fits in what Pi shows of a tool result', () => {
  const { rows, manager } = home(351);
  assert.ok(Buffer.byteLength(JSON.stringify(rows)) > 50 * 1024, 'the raw table is over the cut');
  const { data } = crewStatusView(ok(rows), manager);
  assert.equal(Object.keys(data).length, 26);
  assert.ok(Buffer.byteLength(JSON.stringify(data)) < 50 * 1024);
});

test('collected side windows piling up do not grow the answer', () => {
  const few = home(10);
  const many = home(5000);
  const size = ({ rows, manager }) => Buffer.byteLength(JSON.stringify(crewStatusView(ok(rows), manager).data));
  assert.equal(size(many), size(few));
});

test('a failed reply passes through untouched, and without a roster nothing is left out', () => {
  const failed = { ok: false, data: { error: 'crew API request failed: down' } };
  assert.equal(crewStatusView(failed, managerOf([])), failed);
  const { data } = crewStatusView(ok({ a: heavy(), b: heavy() }), null);
  assert.deepEqual(Object.keys(data), ['a', 'b']);
});
