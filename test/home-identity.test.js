'use strict';

// home-identity.test.js — 成员工作区的家里身份派生（家是壳子时自动有）和
// 共享的认领计算。模块级用真 rosterStore + 临时 agents.json；口子级用真 express。

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { build } = require('../src/server');
const { AgentManager } = require('../src/lib/agent-manager');
const { createRosterStore } = require('../src/lib/roster-store');
const { buildIdentity } = require('../src/lib/identity');
const { WorkspaceRules } = require('../src/lib/workspace');
const { normalizeAgent } = require('../src/config');
const {
  applyHomeIdentityClaim, deriveMissingHomeIdentities, deriveWorkspaceIdentity,
  takenHomeIdentityNames,
} = require('../src/lib/home-identity');

const TOKEN = 'home-identity-test-token';
const ID_FORMAT = /^[a-z][a-z0-9_-]{0,63}$/;

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-identity-'));
  cleanupDirs.push(dir);
  return dir;
}

// 真 rosterStore + 真 AgentManager + 真 identity/workspace，文件落临时目录。
function rig(t, { workspaces = [], agents = [] } = {}) {
  const dir = directory(t);
  const agentsFile = path.join(dir, 'agents.json');
  const document = { ...(workspaces.length ? { workspaces } : {}), agents };
  fs.writeFileSync(agentsFile, JSON.stringify(document, null, 2) + '\n');
  const config = { workspaces: workspaces.map(item => ({ ...item })) };
  const manager = new AgentManager(agents.map(agent => normalizeAgent(agent, config.workspaces)), { dataDir: dir });
  const identity = buildIdentity(manager.list(), () => config.workspaces);
  const workspace = new WorkspaceRules(manager.list(), () => config.workspaces);
  const rosterStore = createRosterStore({
    manager, identity, workspace, config, roster: agents.map(agent => ({ ...agent })), agentsFile,
  });
  const logs = [];
  const say = (level, text) => logs.push({ level, text });
  return { dir, agentsFile, manager, identity, workspace, rosterStore, logs, say };
}

const readDocument = agentsFile => JSON.parse(fs.readFileSync(agentsFile, 'utf8'));

test('派生：起来时缺身份的工作区补齐，工作区和它的主窗都写进名册文件', t => {
  const workspaces = [{ id: 'seat-one', displayName: 'Moon Lab', workDir: '/tmp/seat-one' }];
  const agents = [{ id: 'win-one', workspace: 'seat-one', displayName: '阿月' }];
  const h = rig(t, { workspaces, agents });
  const derived = deriveMissingHomeIdentities({ rosterStore: h.rosterStore, manager: h.manager, say: h.say });
  assert.deepEqual(derived, ['seat-one']);
  const onDisk = readDocument(h.agentsFile);
  assert.equal(onDisk.workspaces[0].homeIdentity.id, 'moon-lab');
  assert.ok(ID_FORMAT.test(onDisk.workspaces[0].homeIdentity.id));
  assert.deepEqual(onDisk.workspaces[0].homeIdentity.aliases, []);
  assert.equal(onDisk.workspaces[0].homeIdentity.name, 'Moon Lab', 'name 用鼠名');
  assert.deepEqual(onDisk.agents[0].homeIdentity, onDisk.workspaces[0].homeIdentity,
    '没地址的主窗抄一份工作区地址');
  assert.equal(h.manager.get('win-one').homeIdentity?.id, 'moon-lab', 'manager 里的窗口也拿到了');
});

test('派生：手动认领过的不动，整个文件逐字不变', t => {
  const workspaces = [{ id: 'seat-one', displayName: 'Moon Lab', workDir: '/tmp/seat-one',
    homeIdentity: { id: 'claimed-id', name: '认领先的', aliases: ['领'] } }];
  const agents = [{ id: 'win-one', workspace: 'seat-one', displayName: '阿月',
    homeIdentity: { id: 'claimed-id', name: '认领先的', aliases: ['领'] } }];
  const h = rig(t, { workspaces, agents });
  const before = fs.readFileSync(h.agentsFile, 'utf8');
  assert.deepEqual(deriveMissingHomeIdentities({ rosterStore: h.rosterStore, manager: h.manager, say: h.say }), []);
  assert.equal(fs.readFileSync(h.agentsFile, 'utf8'), before);
});

test('派生：锁定工作区照旧不支持，不派生', t => {
  const workspaces = [{ id: 'locked-seat', displayName: 'Locked', workDir: '/tmp/locked',
    mouse: { displayName: '锁鼠', runner: 'pi', pi: { command: ['pi'], provider: 'test', model: 'm', extensions: [] } } }];
  const h = rig(t, { workspaces, agents: [] });
  assert.deepEqual(deriveMissingHomeIdentities({ rosterStore: h.rosterStore, manager: h.manager, say: h.say }), []);
  assert.equal(readDocument(h.agentsFile).workspaces[0].homeIdentity, undefined);
});

test('派生：显示名全是中文 ⇒ 用工作区 id；UUID 工作区 id ⇒ w 加前 8 位十六进制', () => {
  const chinese = { id: 'mousecrew', displayName: '鼠窝', workDir: '/tmp/a' };
  assert.equal(deriveWorkspaceIdentity(chinese, new Set()).id, 'mousecrew');
  const uuid = { id: '3f6a9b2c-1234-4abc-8def-0123456789ab', displayName: '鼠窝', workDir: '/tmp/b' };
  assert.equal(deriveWorkspaceIdentity(uuid, new Set()).id, 'w3f6a9b2c');
  const digitName = { id: 'fine-id', displayName: '123 数字开头', workDir: '/tmp/c' };
  assert.equal(deriveWorkspaceIdentity(digitName, new Set()).id, 'fine-id');
});

test('派生：id 撞了加 -2、-3 直到不撞', () => {
  const taken = new Set(['moon-lab', 'moon-lab-2']);
  assert.equal(deriveWorkspaceIdentity({ id: 'x1', displayName: 'Moon Lab' }, taken).id, 'moon-lab-3');
});

test('派生：名字撞了写不进 ⇒ 这个工作区跳过记一行日志，别的照派', t => {
  // seat-one 手动认领了「阿月」；seat-two 的显示名派生出的鼠名也是「阿月」——
  // 两个同名工作区本来就进不了名册，撞的是进来后的家里身份名字。
  const workspaces = [
    { id: 'seat-one', displayName: 'Moon Lab', workDir: '/tmp/seat-one',
      homeIdentity: { id: 'claimed', name: '阿月', aliases: [] } },
    { id: 'seat-two', displayName: '阿月', workDir: '/tmp/seat-two' },
    { id: 'seat-three', displayName: 'Else', workDir: '/tmp/seat-three' },
  ];
  const h = rig(t, { workspaces, agents: [] });
  const derived = deriveMissingHomeIdentities({ rosterStore: h.rosterStore, manager: h.manager, say: h.say });
  assert.deepEqual(derived, ['seat-three'], 'seat-two 派生的名字和 seat-one 认领的撞了，跳过');
  const onDisk = readDocument(h.agentsFile);
  assert.equal(onDisk.workspaces[0].homeIdentity.id, 'claimed', '手动认领过的不动');
  assert.equal(onDisk.workspaces[1].homeIdentity, undefined);
  assert.equal(onDisk.workspaces[2].homeIdentity?.id, 'else');
  assert.equal(h.logs.filter(row => row.level === 'warn' && row.text.includes('seat-two')).length, 1);
});

test('认领计算：设置口子同一套——没名字的补鼠名、唯一没地址的主窗抄一份', () => {
  const roster = [
    { id: 'win-one', workspace: 'seat-one' },
    { id: 'win-side', workspace: 'seat-one', side: { parent: 'win-one', branch: 'b', parentThread: '线' } },
  ];
  const workspaces = [{ id: 'seat-one', displayName: 'Moon Lab' }];
  const claim = applyHomeIdentityClaim({
    roster, workspaces, workspaceId: 'seat-one',
    homeIdentity: { id: 'new-id', aliases: [] }, mouseName: '阿月',
  });
  assert.deepEqual(claim.named, { id: 'new-id', name: '阿月', aliases: [] });
  assert.equal(claim.addressless, 'win-one', '两扇窗里只有主窗没地址');
  assert.deepEqual(claim.nextRoster.find(a => a.id === 'win-one').homeIdentity, claim.named);
  assert.equal(claim.nextRoster.find(a => a.id === 'win-side').homeIdentity, undefined, '副窗不动');
  assert.deepEqual(claim.nextWorkspaces[0].homeIdentity, claim.named);
  assert.equal(claim.nextWorkspaces[0].mouseName, '阿月');
});

test('认领计算：撤销（homeIdentity: null）清掉工作区身份', () => {
  const roster = [{ id: 'win-one', workspace: 'seat-one', homeIdentity: { id: 'old', aliases: [] } }];
  const workspaces = [{ id: 'seat-one', displayName: 'Moon Lab', homeIdentity: { id: 'old', name: '阿月', aliases: [] } }];
  const claim = applyHomeIdentityClaim({
    roster, workspaces, workspaceId: 'seat-one', homeIdentity: null, mouseName: '阿月',
  });
  assert.equal(claim.named, null);
  assert.equal(claim.addressless, null);
  assert.equal(claim.nextWorkspaces[0].homeIdentity, null);
});

test('派生：taken 名单同时收工作区和窗口的家里身份', () => {
  const taken = takenHomeIdentityNames(
    [{ id: 's1', homeIdentity: { id: 'ws-id', name: '窝名', aliases: ['窝'] } }],
    [{ id: 'w1', homeIdentity: { id: 'win-id', aliases: ['窗'] } }],
  );
  for (const name of ['ws-id', '窝名', '窝', 'win-id', '窗']) assert.ok(taken.has(name), name);
  assert.equal(taken.has('别的'), false);
});

// ---- 口子级（真 express + 真 build）：起来补齐 / 新建带上 / 改名不重派 / external 逐字不变 ----

async function boot(t, { workspaces = [], agents = [], homeBridge = undefined } = {}) {
  const dir = directory(t);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  fs.writeFileSync(agentsFile, JSON.stringify({
    ...(workspaces.length ? { workspaces } : {}), agents,
  }, null, 2) + '\n');
  const config = {
    host: '127.0.0.1', port: 0,
    dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'),
    claudeAccountsDir: path.join(dir, 'claude-accounts'),
    projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
    workspaces: workspaces.map(item => ({ ...item })),
    ...(homeBridge ? { homeBridge } : {}),
  };
  const ctx = build({ config, agents: agents.map(a => normalizeAgent(a, config.workspaces)),
    roster: agents.map(a => ({ ...a })), agentsFile });
  const server = http.createServer(ctx.app);
  t.after(async () => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.lifetick.stop();
    ctx.threadWatcher.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    if (server.closeAllConnections) server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body) => {
    const res = await fetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* no body */ }
    return { status: res.status, body: json };
  };
  return { ctx, call, dir, agentsFile };
}

const mousecrewHome = dir => ({
  kind: 'mousecrew',
  privateUrl: 'http://127.0.0.1:9', publicUrl: 'http://127.0.0.1:9',
  tokenFile: path.join(dir, 'home-token.json'),
});

test('起来补齐：家是壳子时，缺身份的工作区在后台起来时派生上', async t => {
  const workspaces = [{ id: 'seat-one', displayName: 'Moon Lab', workDir: '/tmp/seat-one' }];
  const agents = [{ id: 'win-one', workspace: 'seat-one', displayName: '阿月' }];
  const h = await boot(t, { workspaces, agents, homeBridge: mousecrewHome(directory(t)) });
  const onDisk = readDocument(h.agentsFile);
  assert.equal(onDisk.workspaces[0].homeIdentity?.id, 'moon-lab');
  assert.equal(onDisk.agents[0].homeIdentity?.id, 'moon-lab');
});

test('新建工作区：家是壳子时建好就有家里身份，回包里也带着', async t => {
  const h = await boot(t, {
    workspaces: [{ id: 'seat-one', displayName: 'Moon Lab', workDir: '/tmp/seat-one',
      homeIdentity: { id: 'moon-lab', name: '阿月', aliases: [] } }],
    agents: [],
    homeBridge: mousecrewHome(directory(t)),
  });
  const made = await h.call('POST', '/api/workspaces', { displayName: 'Star 野台', workDir: h.dir });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.workspace.homeIdentity?.id, 'star');
  assert.ok(ID_FORMAT.test(made.body.workspace.homeIdentity.id));
  const onDisk = readDocument(h.agentsFile);
  assert.equal(onDisk.workspaces[1].homeIdentity.id, 'star');
});

test('新建工作区：派生的名字和已有的撞了 ⇒ 建好但跳过派生、记一行日志', async t => {
  const h = await boot(t, {
    workspaces: [{ id: 'seat-one', displayName: 'Moon Lab', workDir: '/tmp/seat-one',
      homeIdentity: { id: 'claimed', name: '阿月', aliases: [] } }],
    agents: [],
    homeBridge: mousecrewHome(directory(t)),
  });
  // 新工作区显示名「阿月」→ 派生的鼠名和 seat-one 认领的撞 → 跳过。
  const made = await h.call('POST', '/api/workspaces', { displayName: '阿月', workDir: h.dir });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.workspace.homeIdentity, undefined);
  const warns = h.ctx.logbook.query({ q: '派生家里身份' }).entries;
  assert.equal(warns.length, 1);
});

test('改工作区显示名：已派生的家里身份不跟着变', async t => {
  const workspaces = [{ id: 'seat-one', displayName: 'Moon Lab', workDir: '/tmp/seat-one' }];
  const h = await boot(t, { workspaces, agents: [], homeBridge: mousecrewHome(directory(t)) });
  assert.equal(readDocument(h.agentsFile).workspaces[0].homeIdentity?.id, 'moon-lab');
  const renamed = await h.call('PATCH', '/api/workspaces/seat-one', { displayName: '改名了' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(readDocument(h.agentsFile).workspaces[0].homeIdentity?.id, 'moon-lab');
});

test('external：起来和新建以后名册文件逐字不变，工作区不带家里身份', async t => {
  const workspaces = [{ id: 'seat-one', displayName: 'Moon Lab', workDir: '/tmp/seat-one' }];
  const h = await boot(t, {
    workspaces, agents: [],
    homeBridge: { privateUrl: 'http://127.0.0.1:9', publicUrl: 'http://127.0.0.1:9',
      tokenFile: path.join(directory(t), 'home-token.json') },
  });
  const afterBoot = fs.readFileSync(h.agentsFile, 'utf8');
  assert.ok(!afterBoot.includes('homeIdentity'), '起来时一个都不派生');
  const made = await h.call('POST', '/api/workspaces', { displayName: 'Second', workDir: h.dir });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.workspace.homeIdentity, undefined);
  const onDisk = readDocument(h.agentsFile);
  assert.deepEqual(onDisk.workspaces[0], workspaces[0], '原来的工作区逐字不变');
  assert.ok(!Object.hasOwn(onDisk.workspaces[1], 'homeIdentity'));
});
