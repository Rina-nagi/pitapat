'use strict';

const path = require('node:path');
const assert = require('node:assert/strict');
const conversationScope = require('../kit/core/conversationArchive/conversationScope');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');
const { open } = require('../src/db');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const MemoryLibrary = require('../src/lib/memory-library');
const createMemoryRecall = require('../src/lib/memory-recall');
const MemoryMove = require('../src/lib/MemoryMove');
const MemberMemoryMove = require('../src/lib/MemberMemoryMove');
const MemoryMoveTransfer = require('../kit/core/memory/MemoryMoveTransfer');
const contentHash = require('../kit/core/memory/contentHash');
const HubMove = require('../desktop/main/HubMove');
const HubSelection = require('../desktop/main/HubSelection');
const LOCAL = { partition: '', workspaceId: 'seat' };
const HOME = { partition: 'device-partition', workspaceId: 'home-seat' };

function entry(id, patch = {}) {
  return { id, content: `海边捡到的第${id}枚橙色贝壳，放在书桌右边的小木盒里。`, title: `贝壳${id}`,
    focus: '海边', happenedAt: '2026-01-03', type: '日常', quote: '那天海边有橙色的贝壳。', quoteChecked: true,
    source: 'hand', status: 'current', reviewReason: null, topics: ['海边'], valence: 0.5, arousal: 0.4,
    tension: 0.1, confidence: 0.9, links: [], triggers: ['吃饭'], aliases: ['很长很长的橙色贝壳'],
    antiTriggers: ['白色贝壳'], createdAt: '2026-01-04T00:00:00.000Z', updatedAt: '2026-02-03T00:00:00.000Z', ...patch };
}

function database(t) {
  const { root } = temporaryRoot(t);
  const store = open(path.join(root, 'store.db'));
  const memory = new MemoryLibrary({ store, archive: { ready: true, repository: { entries: () => [] }, exportFor: () => [] } });
  const move = new MemoryMove(memory);
  t.after(() => store.close());
  return { root, store, memory, move, repository: memory.repository };
}

function seed(memory, scope, item) {
  const repository = memory.repository;
  const id = repository.insert({ ...item, ...scope, ...repository.bonusColumns(item), contentHash: contentHash(item.content) });
  repository.insertKeys(id, [['trigger', item.triggers], ['alias', item.aliases], ['anti', item.antiTriggers]]);
  return id;
}

function member(memory, bridge = { config: { kind: 'mousecrew' } }, windows) {
  windows ||= [{ id: 'window', workspace: 'seat', transport: 'local', homeIdentity: { id: 'home-window' } }];
  const manager = { list: () => windows, get: id => windows.find(window => window.id === id) };
  return new MemberMemoryMove({ manager, memory, homeBridge: bridge });
}

async function migrate(source, target, options = {}) {
  const moving = member(source.memory), manifest = moving.manifest('window');
  await new MemoryMoveTransfer({ manifest, page: after => moving.page('window', after), current: () => {},
    send: body => target.move.accept('device', HOME, body), ...options }).run();
  return { manifest, moving };
}

function desktop(t, source, target) {
  const { files: privateFiles } = createFakeWindowsPrivateFiles();
  const selection = new HubSelection({ file: path.join(source.root, 'hub.json'), logger() {}, privateFiles });
  selection.save(value => {
    value.homeDeviceId = 'home';
    value.members.local = { homeDeviceId: 'home', configFingerprint: 'family', needsRestart: false };
  });
  const moving = member(source.memory), calls = [], logs = [], h = { intercept: null };
  const request = async (id, method, route, body) => {
    calls.push({ id, method, route, body });
    const intercepted = await h.intercept?.(id, route, body);
    if (intercepted !== undefined) return intercepted;
    if (route === '/api/archive-move/export') return { kind: 'mousecrew', windows: [] };
    if (route === '/api/memory-move/export') return body.windowId ? moving.page(body.windowId, body.after)
      : { kind: 'mousecrew', windows: moving.windows().map(window => moving.manifest(window.id)) };
    if (route === '/api/memory-move/commit') return moving.commit(body.windowId, body);
    if (route === '/api/agent/home-window/memory/move') return target.move.accept('device', HOME, body);
    throw new Error(`unexpected ${route}`);
  };
  h.make = () => new HubMove({ selection, request, devices: () => [{ id: 'home', state: 'ready' },
    { id: 'local', state: 'ready', homeBridge: { connected: true } }], logger: text => logs.push(text), notify() {} });
  Object.assign(h, { selection, calls, logs, moving, privateFiles, worker: h.make() });
  t.after(() => h.worker.stop());
  return h;
}

const liveMemory = h => h.ctx.manager.deps.getMemory();
const backups = h => h.ctx.store.db.prepare('SELECT * FROM memory_moved_entries ORDER BY backup_id').all();

function localRecall(h, id) {
  const recall = createMemoryRecall({ memory: liveMemory(h), store: h.ctx.store, manager: h.ctx.manager,
    homeBridge: h.ctx.homeBridge, logbook: h.ctx.logbook });
  return recall.prefix({ runtime: { cfg: { id, workspace: 'seat', transport: 'local',
    compactKind: 'companion', memory: { library: true, recall: true } }, localSessionId: id },
    caller: 'dm', message: '那枚橙色贝壳还在吗', messageId: 1, messageAt: entry(1).createdAt });
}

function seedThreeMemories(h) {
  const memory = liveMemory(h), one = seed(memory, LOCAL, entry(1, { triggers: ['橙色贝壳'] }));
  seed(memory, LOCAL, entry(2, { status: 'review', source: 'import', reviewReason: `similar:${one}` }));
  seed(memory, LOCAL, entry(3, { links: [{ to: one, label: '一起', why: '同一天' }] }));
  assert.match(localRecall(h, 'local-before'), /海边捡到的第1枚/, '真后台搬前的本机召回能读到条目');
  return memory.list(LOCAL);
}

async function verifyMovedMemories(home, peer, before) {
  const scope = conversationScope(home.ctx.manager.get('home-window'));
  const arrived = liveMemory(home).list(scope);
  assert.equal(arrived.length, 3);
  const listed = await home.request('POST', '/api/agent/home-window/memory/list', {});
  assert.equal(listed.status, 200);
  assert.equal(listed.body.entries.length, 3);
  const first = arrived.find(row => row.content === entry(1).content);
  assert.equal(first.status, 'current', '家里那条还是已批');
  for (const old of before) {
    const next = arrived.find(row => row.content === old.content);
    for (const key of ['content', 'source', 'status', 'createdAt', 'updatedAt', 'triggers', 'aliases', 'antiTriggers'])
      assert.deepEqual(next[key], old[key], key);
  }
  assert.equal(arrived.find(row => row.content === entry(2).content).reviewReason, `similar:${first.id}`);
  assert.deepEqual(arrived.find(row => row.content === entry(3).content).links.map(link => link.to), [first.id]);
  assert.deepEqual(liveMemory(peer).list(LOCAL), []);
  assert.equal(backups(peer).length, 3);
  assert.equal(liveMemory(peer).listPage(LOCAL, {}).entries.length, 0);
  assert.equal(localRecall(peer, 'local-after'), '', '真后台搬后本机召回读不到条目');
}

module.exports = { LOCAL, HOME, entry, database, seed, member, migrate, desktop, liveMemory, seedThreeMemories, verifyMovedMemories };
