'use strict';

// bridged-roster.test.js — 家这头「经桥住在别处的鼠」的登记：在线判定只由
// 那台最后一次推名册/报状态的时刻决定（假钟，不等真 60 秒）；撤换、清扫、
// 注册入口的形状在 routes-*.test.js 的 express 级用例里。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentManager } = require('../src/lib/agent-manager');
const { buildIdentity } = require('../src/lib/identity');
const { WorkspaceRules } = require('../src/lib/workspace');
const { normalizeAgent } = require('../src/config');
const { createBridgedRoster } = require('../src/lib/bridged-roster');

// 盘上那份名册（真实现是设备钥匙的 binding；这里只把读/写那两下和「收回一把钥匙」的通知照抄）
function bindingsStub(...keyIds) {
  let records = keyIds.map(id => ({ id }));
  const listeners = [];
  return { read: () => records,
    write: (id, binding) => { records = [...records.filter(row => row.id !== id), { id, binding: structuredClone(binding) }]; },
    onRevoked: listener => { listeners.push(listener); },
    revoke: id => {
      records = records.filter(row => row.id !== id);
      for (const listener of listeners) listener(id);
    } };
}

function rig(t, { agents = [], workspaces = [], deviceBindings, onWindowDropped = () => {}, say = () => {}, deviceNameForKey = () => null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridged-roster-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manager = new AgentManager(agents.map(agent => normalizeAgent(agent, workspaces)), { dataDir: dir });
  const identity = buildIdentity(manager.list(), () => workspaces);
  const workspace = new WorkspaceRules(manager.list(), () => workspaces);
  let clock = 100_000;
  const bridged = createBridgedRoster({
    manager, identity, workspace, now: () => clock, offlineAfterMs: 60_000,
    ...(deviceBindings ? { deviceBindings } : {}), onWindowDropped, say, deviceNameForKey,
  });
  t.after(() => bridged.detach());
  return { manager, identity, workspace, bridged, tick: ms => { clock += ms; } };
}

const ENTRY = { id: 'mouseb', mouse: 'mouseb', name: 'B鼠', kind: 'main', thread: null, collected: false };
const SIDE = { id: 'mouseb-s1234abc', mouse: 'mouseb', name: 'B鼠 · 实验线', kind: 'side',
  thread: '实验线', collected: false };

test('推名册登记上 ⇒ 在线；60 秒没动静 ⇒ 离线留在名册里；再推一次名册 ⇒ 回到在线', t => {
  const h = rig(t);
  const { accepted } = h.bridged.applyPush('dev-a', [ENTRY]);
  assert.deepEqual(accepted, ['mouseb']);
  assert.equal(h.bridged.statusEntries().get('mouseb').online, true);

  h.tick(61_000);
  assert.equal(h.bridged.statusEntries().get('mouseb').online, false, '连续 60 秒没推名册也没报状态');
  assert.ok(h.manager.get('mouseb'), '离线的条目留在名册里');

  h.bridged.applyPush('dev-a', [ENTRY]);
  assert.equal(h.bridged.statusEntries().get('mouseb').online, true);
});

test('60 秒没动静后那台报一次状态 ⇒ 回到在线', t => {
  const h = rig(t);
  h.bridged.applyPush('dev-a', [ENTRY]);
  h.tick(61_000);
  assert.equal(h.bridged.statusEntries().get('mouseb').online, false);
  assert.equal(h.bridged.notePresence('mouseb'), true);
  assert.equal(h.bridged.statusEntries().get('mouseb').online, true);
});

test('另一台设备的活跃不动这一台的判定；不认识的状态上报不收', t => {
  const h = rig(t);
  h.bridged.applyPush('dev-a', [ENTRY]);
  h.bridged.applyPush('dev-b', [{ ...ENTRY, id: 'mousec', mouse: 'mousec', name: 'C鼠' }]);
  h.tick(61_000);
  h.bridged.notePresence('mousec');
  assert.equal(h.bridged.statusEntries().get('mouseb').online, false, 'dev-a 还是离线');
  assert.equal(h.bridged.statusEntries().get('mousec').online, true);
  assert.equal(h.bridged.notePresence('not-registered'), false);
});

test('整份替换：少了的条目撤掉、多了的登记上、变了的更新', t => {
  const h = rig(t);
  h.bridged.applyPush('dev-a', [ENTRY, SIDE]);
  h.bridged.applyPush('dev-a', [{ ...ENTRY, name: 'B鼠改' }]);
  assert.equal(h.manager.get('mouseb-s1234abc'), null, '副窗撤掉');
  assert.equal(h.manager.get('mouseb').displayName, 'B鼠改', '主窗名字更新');
  assert.equal(h.identity.displayNameOf('mouseb'), 'B鼠改', '认人那份跟着刷');
  assert.equal(h.workspace.get('mouseb')?.displayName, 'B鼠改', '派单那份也刷');
});

test('登记和撤掉都同时刷 identity 和 workspace 两份', t => {
  const h = rig(t);
  h.bridged.applyPush('dev-a', [SIDE]);
  assert.equal(h.identity.displayNameOf('mouseb-s1234abc'), 'B鼠 · 实验线');
  assert.equal(h.workspace.get('mouseb-s1234abc')?.side?.parentThread, '实验线');
  h.bridged.applyPush('dev-a', []);
  assert.equal(h.identity.displayNameOf('mouseb-s1234abc'), 'mouseb-s1234abc', '撤掉后 identity 不认了');
  assert.equal(h.workspace.get('mouseb-s1234abc'), null);
});

test('登记不进 agents.json；本机名册变化（manager 事件）顶掉撞名的登记', t => {
  const h = rig(t, { agents: [{ id: 'local-one', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', displayName: '本机窗' }] });
  h.bridged.applyPush('dev-a', [ENTRY]);
  // 本机新起一扇同名窗口：manager.add 触发 roster:local，清扫撤掉登记那条
  h.manager.add(normalizeAgent({ id: 'local-two', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', displayName: 'B鼠' }));
  assert.equal(h.manager.get('mouseb')?.id, undefined, '本机优先，登记撤掉');
  // 撤掉以后那台再推：和本机撞名 ⇒ taken
  const { rejected } = h.bridged.applyPush('dev-a', [ENTRY]);
  assert.deepEqual(rejected, [{ id: 'mouseb', reason: 'taken', clash: 'B鼠' }]);
});

test('空名册也是一次接触：整份清空它自己那份、lastSeen 照刷', t => {
  const h = rig(t);
  h.bridged.applyPush('dev-a', [ENTRY]);
  const { accepted } = h.bridged.applyPush('dev-a', []);
  assert.deepEqual(accepted, []);
  assert.equal(h.manager.get('mouseb'), null);
  assert.deepEqual([...h.bridged.statusEntries().keys()], []);
});

test('撞名和认人一样不分大小写：本机 id / 显示名 / 别名 / 家里身份，异体都算撞', t => {
  // 工作区的家里身份经 normalizeAgent 落到窗口的 workspaceIdentity 上
  const h = rig(t, { agents: [{ id: 'local-one', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', displayName: 'MouseB', workspace: 'seat',
    aliases: ['AliasC'], homeIdentity: { id: 'home-d', aliases: [] } }],
    workspaces: [{ id: 'seat', displayName: '工位', workDir: '/tmp',
      homeIdentity: { id: 'ws-e', aliases: [] } }] });
  for (const name of ['LOCAL-ONE', 'mouseb', 'aliasc', 'HOME-D', 'WS-E']) {
    const { accepted, rejected } = h.bridged.applyPush('dev-a', [
      { id: 'guestx', mouse: 'guestx', name, kind: 'main', thread: null, collected: false }]);
    assert.deepEqual(accepted, [], name);
    assert.equal(rejected[0].reason, 'taken', name);
    assert.equal(rejected[0].clash, name, 'clash 是撞上的那个名字');
  }
  // 推上来的 id 撞本机显示名也一样拦
  const r = h.bridged.applyPush('dev-a', [
    { id: 'guesty', mouse: 'guesty', name: '不一样', kind: 'main', thread: null, collected: false },
    { id: 'mouseb', mouse: 'mouseb', name: '另一个名', kind: 'main', thread: null, collected: false }]);
  assert.deepEqual(r.accepted, ['guesty']);
  assert.deepEqual(r.rejected, [{ id: 'mouseb', reason: 'taken', clash: 'mouseb' }],
    'id mouseb 撞本机显示名 MouseB');
});

test('撞名不分大小写：别台登记过的、同一批里的，异体都算撞', t => {
  const h = rig(t);
  h.bridged.applyPush('dev-a', [{ id: 'guest', mouse: 'guest', name: 'MouseB', kind: 'main',
    thread: null, collected: false }]);
  // 别台异体
  const other = h.bridged.applyPush('dev-b', [{ id: 'newbie', mouse: 'newbie', name: 'mouseb',
    kind: 'main', thread: null, collected: false }]);
  assert.deepEqual(other.accepted, []);
  assert.deepEqual(other.rejected, [{ id: 'newbie', reason: 'taken', clash: 'mouseb' }]);
  // 别台的 id 异体也撞（id 本身小写，这里撞的是名字那一路）
  const byId = h.bridged.applyPush('dev-b', [{ id: 'newbie2', mouse: 'newbie2', name: 'GUEST',
    kind: 'main', thread: null, collected: false }]);
  assert.deepEqual(byId.rejected, [{ id: 'newbie2', reason: 'taken', clash: 'GUEST' }],
    'name GUEST 撞别台登记的 id guest');
  // 同一批里两条异体：先到先登，后面的 taken
  const batch = h.bridged.applyPush('dev-c', [
    { id: 'one', mouse: 'one', name: 'SameName', kind: 'main', thread: null, collected: false },
    { id: 'two', mouse: 'two', name: 'samename', kind: 'main', thread: null, collected: false }]);
  assert.deepEqual(batch.accepted, ['one']);
  assert.deepEqual(batch.rejected, [{ id: 'two', reason: 'taken', clash: 'samename' }]);
});

test('本机新起的异体同名窗口顶掉登记（sweepLocal 也不分大小写）', t => {
  const h = rig(t);
  h.bridged.applyPush('dev-a', [{ id: 'guest', mouse: 'guest', name: 'MouseB', kind: 'main',
    thread: null, collected: false }]);
  assert.ok(h.manager.get('guest'));
  h.manager.add(normalizeAgent({ id: 'local-b', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', displayName: 'mouseb' }));
  assert.equal(h.manager.get('guest'), null, '本机异体同名 ⇒ 登记撤掉');
});

// 名册行的 mouseName/mouseAliases 进 cfgFor 的 aliases，compile 就能按鼠名认到经桥窗口。
// 撞了本机名字的别名不收，别的照收。

test('名册行带 mouseName/mouseAliases ⇒ 注册的 aliases 里带鼠 id、鼠名、鼠别名', t => {
  const h = rig(t);
  h.bridged.applyPush('dev-a', [{ id: 'mouseb-main', mouse: 'mouseb', name: 'B鼠',
    kind: 'main', thread: null, collected: false,
    mouseName: 'BigMouse', mouseAliases: ['大鼠', 'BM'] }]);
  const cfg = h.manager.get('mouseb-main');
  assert.deepEqual(cfg.aliases, ['mouseb', 'BigMouse', '大鼠', 'BM']);
  assert.equal(cfg.workspaceIdentity.id, 'mouseb');
  assert.equal(cfg.workspaceIdentity.name, 'BigMouse');
  assert.deepEqual(cfg.workspaceIdentity.aliases, ['大鼠', 'BM']);
});

test('名册行不带 mouseName/mouseAliases（旧成员）⇒ aliases 只带鼠 id', t => {
  const h = rig(t);
  h.bridged.applyPush('dev-a', [ENTRY]);
  const cfg = h.manager.get('mouseb');
  assert.deepEqual(cfg.aliases, ['mouseb']);
  assert.equal(cfg.workspaceIdentity.id, 'mouseb');
  assert.deepEqual(cfg.workspaceIdentity.aliases, []);
});

test('鼠名撞了本机窗口名 ⇒ 那个别名不收，别的照收；条目本身不拒', t => {
  const h = rig(t, {
    agents: [{ id: 'local-one', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp', displayName: 'ClashName' }],
    workspaces: [{ id: 'ws-one', displayName: 'One' }],
  });
  const { accepted, rejected } = h.bridged.applyPush('dev-a', [{
    id: 'mouseb-main', mouse: 'mouseb', name: 'B鼠', kind: 'main', thread: null,
    collected: false, mouseName: 'ClashName', mouseAliases: ['clashname', 'BM'] }]);
  assert.deepEqual(accepted, ['mouseb-main']);
  assert.deepEqual(rejected, [], '条目本身不撞名，照收');
  const cfg = h.manager.get('mouseb-main');
  assert.deepEqual(cfg.aliases, ['mouseb', 'BM'],
    'ClashName 和 clashname 都撞了本机 displayName（不分大小写），不收');
  assert.equal(cfg.workspaceIdentity.name, undefined, '撞了的鼠名也不进 workspaceIdentity');
  assert.deepEqual(cfg.workspaceIdentity.aliases, ['BM']);
});

test('鼠 id 撞了本机窗口名 ⇒ 鼠 id 不进 aliases，但 workspaceIdentity.id 照旧', t => {
  const h = rig(t, {
    agents: [{ id: 'local-one', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp', displayName: 'MouseB' }],
    workspaces: [{ id: 'ws-one', displayName: 'One' }],
  });
  h.bridged.applyPush('dev-a', [{ id: 'mouseb-remote', mouse: 'mouseb', name: 'B鼠',
    kind: 'main', thread: null, collected: false }]);
  const cfg = h.manager.get('mouseb-remote');
  assert.deepEqual(cfg.aliases, [], 'mouseb 撞本机 displayName MouseB，不收');
  assert.equal(cfg.workspaceIdentity.id, 'mouseb', 'workspaceIdentity.id 照旧');
});

test('别台已占的鼠名/鼠别名，第二台推同名 ⇒ 那个名字不收（B6）', t => {
  const h = rig(t);
  h.bridged.applyPush('dev-a', [{ id: 'a-main', mouse: 'mousea', name: 'A窗',
    kind: 'main', thread: null, collected: false,
    mouseName: 'SharedName', mouseAliases: ['SharedAlias', 'AOnly'] }]);
  assert.deepEqual(h.manager.get('a-main').aliases, ['mousea', 'SharedName', 'SharedAlias', 'AOnly']);
  // 第二台推一只新鼠，别名撞第一台占着的鼠名和鼠别名（异体也算）
  h.bridged.applyPush('dev-b', [{ id: 'b-main', mouse: 'mouseb', name: 'B窗',
    kind: 'main', thread: null, collected: false,
    mouseName: 'sharedname', mouseAliases: ['SHAREDALIAS', 'BOnly'] }]);
  const cfg = h.manager.get('b-main');
  assert.deepEqual(cfg.aliases, ['mouseb', 'BOnly'],
    'sharedname 撞别台鼠名、SHAREDALIAS 撞别台鼠别名（不分大小写），都不收');
  assert.equal(cfg.workspaceIdentity.name, undefined);
  assert.deepEqual(cfg.workspaceIdentity.aliases, ['BOnly']);
});

test('同 id 配置刷新（unregister 再 register）不算撤：盘上那份名册里 id 还在 ⇒ 不叫撤', t => {
  const dropped = [];
  const h = rig(t, { deviceBindings: bindingsStub('key-1'), onWindowDropped: (id, name) => dropped.push({ id, name }) });
  h.bridged.applyPush('dev-a', [ENTRY, SIDE], 'key-1');
  h.bridged.applyPush('dev-a', [{ ...ENTRY, name: 'B 鼠改' }, SIDE], 'key-1');
  assert.deepEqual(dropped, [], '两个 id 都还在名册里 ⇒ 一个都不叫撤');
  assert.equal(h.manager.get('mouseb').displayName, 'B 鼠改', '刷新照旧生效');
  assert.ok(h.manager.get('mouseb-s1234abc'));
});

test('本机顶掉同名那条 ⇒ 也叫一声撤、带着窗口的名字，登记撤掉', t => {
  const dropped = [];
  const h = rig(t, { deviceBindings: bindingsStub('key-1'), onWindowDropped: (id, name) => dropped.push({ id, name }) });
  h.bridged.applyPush('dev-a', [ENTRY], 'key-1');
  h.manager.add(normalizeAgent({ id: 'local-two', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', displayName: 'B鼠' }));
  assert.deepEqual(dropped, [{ id: 'mouseb', name: 'B鼠' }], '撤的通知带着名字（⛔ 只给 id）');
  assert.equal(h.manager.get('mouseb'), null);
});

const C = { id: 'mousec', mouse: 'mousec', name: 'C鼠', kind: 'main', thread: null, collected: false };
const SERVER = { id: 'mousez', mouse: 'mousez', name: '服务器令牌推的', kind: 'main', thread: null, collected: false };
const HOME = { id: 'local-one', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp', displayName: '本机窗' };

test('收回一把钥匙 ⇒ 那台推上来的登记当场清掉；别的钥匙的登记、家本机窗口原样', t => {
  const dropped = [];
  const said = [];
  const bindings = bindingsStub('key-b', 'key-c', 'key-b2');
  const h = rig(t, {
    agents: [HOME], deviceBindings: bindings, say: (level, text) => said.push({ level, text }),
    onWindowDropped: (id, name) => dropped.push({ id, name }),
  });
  h.bridged.applyPush('dev-b', [ENTRY, SIDE], 'key-b');
  h.bridged.applyPush('dev-c', [C], 'key-c');
  h.bridged.applyPush('dev-s', [SERVER]);
  assert.equal(h.bridged.statusEntries().get('mouseb').residence.device, 'dev-b');

  bindings.revoke('key-b');

  assert.equal(h.manager.get('mouseb'), null, '主窗从家里名册没了');
  assert.equal(h.manager.get('mouseb-s1234abc'), null, '副窗也没了');
  assert.deepEqual(dropped, [{ id: 'mouseb', name: 'B鼠' }, { id: 'mouseb-s1234abc', name: 'B鼠 · 实验线' }],
    '撤的通知带着窗口的名字');
  assert.equal(h.bridged.statusEntries().has('mouseb'), false, '住在哪台里也没有了');
  assert.equal(dropped.length, 2);
  assert.deepEqual(said, [{ level: 'warn', text: '收回 key-b 的钥匙，清掉 2 条经桥登记：mouseb、mouseb-s1234abc' }],
    '日志一行：哪把钥匙、清了几条（不记钥匙的值）');
  assert.ok(h.manager.get('mousec'), 'C 的登记原样在');
  assert.equal(h.bridged.statusEntries().get('mousec').residence.device, 'dev-c');
  assert.ok(h.manager.get('local-one'), '家本机窗口原样在');
  assert.ok(h.manager.get('mousez'), '服务器令牌推的那条（没有 deviceKeyId）原样在');

  assert.throws(() => h.bridged.applyPush('dev-b', [ENTRY], 'key-b'), /device key no longer exists/,
    '收回以后那台再推 ⇒ 403');
  assert.equal(h.bridged.statusEntries().has('mouseb'), false, '被拒的那一推一条都没进来');

  assert.deepEqual(h.bridged.applyPush('dev-b2', [ENTRY, SIDE], 'key-b2').accepted, ['mouseb', 'mouseb-s1234abc'],
    '同一扇窗从别台用同一个 id / 窗口名加入 ⇒ 收下');
  assert.equal(h.bridged.statusEntries().get('mouseb').residence.device, 'dev-b2');
});

test('收回一把没推过名册的钥匙 ⇒ 一个都不动、不叫撤、不记日志', t => {
  const dropped = [];
  const said = [];
  const bindings = bindingsStub('key-b', 'key-idle');
  const h = rig(t, {
    agents: [HOME], deviceBindings: bindings, say: (level, text) => said.push({ level, text }),
    onWindowDropped: (id, name) => dropped.push({ id, name }),
  });
  h.bridged.applyPush('dev-b', [ENTRY], 'key-b');

  bindings.revoke('key-idle');

  assert.deepEqual(dropped, [], '没有可清的，不叫撤');
  assert.deepEqual(said, [], '没有可清的，不记日志');
  assert.ok(h.manager.get('mouseb'));
  assert.equal(h.bridged.statusEntries().get('mouseb').residence.device, 'dev-b');
});

test('收回和那台最后一次推几乎同时 ⇒ 推完再全清；⛔ 清一半', t => {
  const bindings = bindingsStub('key-b');
  const h = rig(t, { deviceBindings: bindings });
  h.bridged.applyPush('dev-b', [ENTRY], 'key-b');
  h.bridged.applyPush('dev-b', [ENTRY, SIDE], 'key-b');

  bindings.revoke('key-b');

  assert.equal(h.manager.get('mouseb'), null);
  assert.equal(h.manager.get('mouseb-s1234abc'), null, '后进的那条也一起清');
  assert.equal(h.bridged.statusEntries().size, 0);
});
