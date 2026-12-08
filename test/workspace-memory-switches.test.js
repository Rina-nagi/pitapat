'use strict';

// 每个工作区两个开关（记忆库、召回）。存在名册那一行的 memory 里，没有这一栏
// 或某一项不是 false 都算开；口子读写它，改完这个工作区的每扇窗当场换配置、不重启。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { createRosterStore } = require('../src/lib/roster-store');
const { normalizeAgent } = require('../src/config');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const { createWorkspaceMemorySwitchesRouter } = require('../src/routes/workspace-memory-switches');
const { open } = require('../src/db');
const MemoryLibrary = require('../src/lib/memory-library');

const QUOTE = '这只风铃是那次在海边买的。';
const ROSTER = [
  { id: 'main', displayName: '开关鼠', workspace: 'ws', runner: 'claude' },
  { id: 'side', displayName: '开关鼠副窗', workspace: 'ws', runner: 'claude', side: { parent: 'main' } },
  { id: 'elsewhere', displayName: '别处鼠', workspace: 'other', runner: 'claude' },
];

async function rig(t, { memory, roster = ROSTER, homeKind = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-memory-switches-'));
  const spaces = [
    { id: 'ws', displayName: '开关鼠', workDir: dir, ...(memory ? { memory } : {}) },
    { id: 'other', displayName: '别处鼠', workDir: dir },
  ];
  const registry = new Map(roster.map(row => [row.id, normalizeAgent(row, spaces)]));
  const updates = [];
  const manager = {
    get: id => registry.get(id) || null,
    list: () => [...registry.values()],
    updateConfig(id, cfg, restart) {
      updates.push({ id, restart, memory: cfg.memory });
      registry.set(id, cfg);
      return true;
    },
  };
  const rosterStore = createRosterStore({
    manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces: spaces }, roster, agentsFile: path.join(dir, 'agents.json'),
  });
  rosterStore.writeRoster(rosterStore.roster);
  const scoped = new ScopedTokenRegistry();
  const authorize = createRequireToken({ loadToken: () => 'server-fixture', scopedTokens: scoped });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { if (authorize(req, res)) next(); });
  app.use(createWorkspaceMemorySwitchesRouter({ rosterStore, manager, homeBridge: { config: { kind: homeKind } } }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const agentsFile = path.join(dir, 'agents.json');
  async function request(method, body, { workspace = 'ws', token = 'server-fixture' } = {}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/workspaces/${workspace}/memory-switches`, {
      method,
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  }
  const rows = () => JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces;
  return { request, updates, rows, agentsFile, registry, scoped };
}

test('没有这一栏就是两个都开；读回来是 true / true', async t => {
  const r = await rig(t);
  assert.deepEqual((await r.request('GET')).body, { workspace: 'ws', library: true, recall: true });
});

test('关一个就把两项都写上；两个都开就把这一栏删掉；没传的那项照旧', async t => {
  const r = await rig(t);
  assert.deepEqual((await r.request('PUT', { library: false })).body,
    { workspace: 'ws', library: false, recall: true });
  assert.deepEqual(r.rows()[0].memory, { library: false, recall: true });
  assert.deepEqual((await r.request('PUT', { recall: false })).body,
    { workspace: 'ws', library: false, recall: false });
  assert.deepEqual(r.rows()[0].memory, { library: false, recall: false });
  assert.deepEqual((await r.request('PUT', { library: true })).body,
    { workspace: 'ws', library: true, recall: false });
  assert.deepEqual(r.rows()[0].memory, { library: true, recall: false });
  assert.deepEqual((await r.request('PUT', { recall: true })).body,
    { workspace: 'ws', library: true, recall: true });
  assert.equal(Object.hasOwn(r.rows()[0], 'memory'), false);
  assert.deepEqual((await r.request('GET')).body, { workspace: 'ws', library: true, recall: true });
});

test('写开关时外部记忆库那一栏原样留着；两个都开也不删', async t => {
  const r = await rig(t, { memory: { external: { since: '2026-11-18T23:00:00.000Z' } } });
  assert.deepEqual((await r.request('PUT', { recall: false })).body, { workspace: 'ws', library: true, recall: false });
  assert.deepEqual(r.rows()[0].memory, {
    external: { since: '2026-11-18T23:00:00.000Z' }, library: true, recall: false,
  });
  assert.deepEqual((await r.request('PUT', { recall: true })).body, { workspace: 'ws', library: true, recall: true });
  assert.deepEqual(r.rows()[0].memory, {
    external: { since: '2026-11-18T23:00:00.000Z' }, library: true, recall: true,
  }, '点过接入以后两个都开着，也不删这一栏');
  assert.deepEqual((await r.request('GET')).body, { workspace: 'ws', library: true, recall: true });
});

test('改开关不重启窗口：这个工作区主窗、副窗当场换配置，别的工作区不动', async t => {
  const r = await rig(t);
  assert.equal((await r.request('PUT', { recall: false })).status, 200);
  assert.deepEqual(r.updates.map(row => [row.id, row.restart, row.memory]), [
    ['main', false, { library: true, recall: false }],
    ['side', false, { library: true, recall: false }],
  ]);
  assert.deepEqual(r.registry.get('main').memory, { library: true, recall: false });
  assert.deepEqual(r.registry.get('side').memory, { library: true, recall: false });
  assert.deepEqual(r.registry.get('elsewhere').memory, { library: true, recall: true });
  assert.deepEqual(r.updates.map(row => row.id), ['main', 'side']);
});

test('开关来回切，库里已有条目的条数、正文、钥匙一条不动', async t => {
  const r = await rig(t);
  const store = open(':memory:');
  t.after(() => store.close());
  const library = new MemoryLibrary({ store, archive: { exportFor: () => [{ speaker: '她', content: QUOTE }] } });
  const scope = { workspaceId: 'ws', partition: '' };
  const [written] = library.write(scope,
    [{ content: '她在海边买了一只风铃。', quote: QUOTE, triggers: ['海边风铃'] }], { source: 'hand' });
  const shape = () => library.list(scope).map(({ id, content, triggers, aliases }) => ({ id, content, triggers, aliases }));
  const before = shape();
  for (const body of [{ library: false }, { recall: false }, { library: true, recall: true }]) {
    assert.equal((await r.request('PUT', body)).status, 200);
  }
  assert.deepEqual(shape(), before);
  assert.equal(before.length, 1);
  assert.equal(before[0].id, written.id);
});

for (const [name, body, status] of [
  ['多给一个键', { library: false, colour: 'red' }, 400],
  ['值不是布尔', { library: 'off' }, 400],
  ['空正文', {}, 400],
  ['正文不是对象', [], 400],
]) {
  test(`PUT 拒绝${name}`, async t => {
    const r = await rig(t);
    const before = fs.readFileSync(r.agentsFile, 'utf8');
    assert.equal((await r.request('PUT', body)).status, status);
    assert.equal(fs.readFileSync(r.agentsFile, 'utf8'), before);
    assert.deepEqual(r.updates, []);
  });
}

test('没有这个工作区 404：读和写都不动手', async t => {
  const r = await rig(t);
  assert.equal((await r.request('GET', undefined, { workspace: 'gone' })).status, 404);
  assert.equal((await r.request('PUT', { library: false }, { workspace: 'gone' })).status, 404);
  assert.deepEqual(r.updates, []);
});

for (const [name, homeKind, window, code] of [
  ['家里那台', 'mousecrew',
    { id: 'main', displayName: '开关鼠', workspace: 'ws', runner: 'claude', transport: 'local',
      homeIdentity: { id: 'home-only', aliases: [] } },
    'home_required'],
  ['远端窗口', null,
    { id: 'main', displayName: '开关鼠', workspace: 'ws', runner: 'claude', transport: 'ssh' }, 'not_local'],
]) {
  test(`${name}：住家仍改成员开关，远端仍409不动`, async t => {
    const r = await rig(t, { homeKind, roster: [window] });
    const before = fs.readFileSync(r.agentsFile, 'utf8');
    const got = await r.request('GET');
    if (code === 'home_required') {
      assert.equal(got.status, 200);
      assert.equal((await r.request('PUT', { library: false })).status, 200);
      assert.equal((await r.request('GET')).body.library, false);
      assert.equal(r.rows()[0].memory.library, false);
      assert.equal(r.registry.get('main').memory.library, false);
    } else {
      assert.equal(got.status, 409);
      assert.equal(got.body.code, code);
      assert.equal((await r.request('PUT', { library: false })).status, 409);
      assert.equal(fs.readFileSync(r.agentsFile, 'utf8'), before);
    }
  });
}

test('没令牌 401、小机窗口令牌 403：这个口子不是窗口的工具', async t => {
  const r = await rig(t);
  assert.equal((await r.request('GET', undefined, { token: 'garbage' })).status, 401);
  const windowToken = r.scoped.create('main');
  assert.equal((await r.request('GET', undefined, { token: windowToken })).status, 403);
  assert.equal((await r.request('PUT', { library: false }, { token: windowToken })).status, 403);
});