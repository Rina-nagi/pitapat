'use strict';

const { EventEmitter } = require('node:events');
const { assert, boot, fs, normalizeAgent, os, path, test } = require('./routes-helpers.cjs');
const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
const { createRosterStore } = require('../src/lib/roster-store');
const { createSideWindows } = require('../src/lib/side-window');

const DAY = 24 * 60 * 60 * 1000;

function windowRow(id, workspace, side = null) {
  return { id, displayName: id, workspace, transport: 'terminal', terminal: { adapter: 'none' }, ...(side ? { side } : {}) };
}

function sideRow(id, workspace, { collectedAt, collected = true } = {}) {
  return windowRow(id, workspace, {
    parent: collected ? 'main' : null,
    parentThread: '主线', branch: `分支-${id}`, collected,
    ...(collectedAt === undefined ? {} : { collectedAt }),
  });
}

async function fixture(t) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-archive-'));
  const now = Date.now();
  const workspaces = [
    { id: 'desk', displayName: 'Desk', workDir, sideArchiveSince: now - 30 * DAY },
    { id: 'idle', displayName: 'Idle', workDir },
  ];
  const raw = [
    windowRow('main', 'desk'),
    sideRow('w-old', 'desk', { collectedAt: now - 8 * DAY }),
    sideRow('w-older', 'desk', { collectedAt: now - 20 * DAY }),
    sideRow('w-legacy', 'desk', {}),
    sideRow('w-other', 'idle', { collectedAt: now - 8 * DAY }),
    sideRow('w-awake', 'desk', { collected: false }),
  ];
  const h = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), {}, { workspaces, agents: raw });
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  return h;
}

test('删了自动归档：留着 sideArchiveSince 的工作区，收起 8 天的照样算进 collectedCount、按页按 id 按线都读得到', async t => {
  const { call, agentsFile } = await fixture(t);
  const listed = await call('GET', '/api/side-windows');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.workspaces.find(row => row.workspace === 'desk'),
    { workspace: 'desk', limit: 3, awake: 1, collectedCount: 3 }, 'no archive field; nothing hidden from the count');
  const page = await call('GET', '/api/side-windows?collected=1&workspace=desk');
  assert.deepEqual(page.body.sides.map(item => item.id), ['w-old', 'w-older', 'w-legacy']);
  assert.deepEqual((await call('GET', '/api/side-windows?ids=w-older,w-other')).body.sides.map(item => item.id), ['w-older', 'w-other']);
  assert.deepEqual((await call('GET', `/api/side-windows?thread=${encodeURIComponent('分支-w-older')}`)).body.sides.map(item => item.id), ['w-older']);
  const stored = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces.find(row => row.id === 'desk');
  assert.ok(Number.isSafeInteger(stored.sideArchiveSince), 'the old field is neither read nor cleaned up');
});

test('开关的写口子没了：PUT /api/workspaces/:id/side-archive 回 404，名册不动', async t => {
  const { call, agentsFile } = await fixture(t);
  const before = fs.readFileSync(agentsFile, 'utf8');
  assert.equal((await call('PUT', '/api/workspaces/desk/side-archive', { enabled: true })).status, 404);
  assert.equal((await call('PUT', '/api/workspaces/idle/side-archive', { enabled: false })).status, 404);
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), before);
});

function collectRig(t, clock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-archive-collect-'));
  const agentsFile = path.join(dir, 'agents.json');
  const workspaces = [{ id: 'ws', displayName: 'W', workDir: dir }];
  const roster = [
    { id: 'main', displayName: 'main', workspace: 'ws', workDir: dir, transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'w-one', displayName: 'one', workspace: 'ws', workDir: dir, transport: 'terminal', terminal: { adapter: 'none' },
      side: { parent: 'main', parentThread: '主线', branch: '分支-a', collected: false, resume: 'session' } },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }, null, 2));
  const store = open(path.join(dir, 'test.db'));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  ensure(store.db);
  const thread = store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES (?, 'tester', 'building', '目标', '下一步', NULL, 'mousecrew', ?, ?, '')`);
  thread.run('主线', 'main', '');
  thread.run('分支-a', 'branch', '主线');
  const registry = new Map(roster.map(row => [row.id, row]));
  const sent = [];
  const manager = Object.assign(new EventEmitter(), {
    get: id => registry.get(id) || null,
    list: () => [...registry.values()],
    add: () => true,
    rename(id, cfg) { const old = registry.get(id); if (old?._rt) cfg._rt = old._rt; registry.set(id, cfg); return true; },
    runtime: id => registry.get(id)?._rt || null,
    prepareOrderResume() {}, recordOrder() {},
    sendBackgroundMessage(id, message, opts) { sent.push({ id, message, opts }); return Promise.resolve({ text: '' }); },
  });
  registry.get('w-one')._rt = { state: 'idle', proc: {}, currentJob: null, backgroundTaskCount: () => 0,
    _backgroundWakePending: false, _backgroundTurn: null, _claudeFollowupsPending: [], status: () => ({}), stop() {} };
  const rosterStore = createRosterStore({ manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces }, roster, agentsFile });
  const logs = [];
  const sides = createSideWindows({ manager, rosterStore, store, homeBridge: null,
    logbook: { append: entry => logs.push(entry.text) }, now: () => clock.now, collectTimeoutMs: 200 });
  return { sides, rosterStore, agentsFile, manager, logs };
}

test('收窗写回 collectedAt，再收起从新的时刻重算', async t => {
  const clock = { now: 10_000_000_000 };
  const { sides, agentsFile, manager } = collectRig(t, clock);
  const stored = () => JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(row => row.id === 'w-one');
  await sides.collect('w-one');
  assert.deepEqual(stored().side, { parent: 'main', parentThread: '主线', branch: '分支-a',
    collected: true, collectedAt: clock.now, resume: 'session' });
  clock.now += 1000;
  manager.rename('w-one', { ...manager.get('w-one'), side: { ...stored().side, collected: false } });
  await sides.collect('w-one');
  assert.equal(stored().side.collected, true);
  assert.equal(stored().side.collectedAt, clock.now, 'a second collect stamps its own moment');
});
