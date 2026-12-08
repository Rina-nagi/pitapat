'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const configLoader = require('../src/config');
const { checkName } = require('../src/lib/thread-rules');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { family, project, thread, board } = require('./home-move-fixture.cjs');

test('撞名后副窗的 branch 和 parentThread 经真实名册保存，运行时与重新读回一致', async t => {
  const { root } = temporaryRoot(t), agentsFile = path.join(root, 'agents.json');
  const branch = '__proto__', parent = '🫧'.repeat(60);
  assert.equal(checkName(branch).ok, true, '现有入口允许的线名必须原样搬迁');
  assert.equal(checkName(parent).ok, true, '父线名已到现有入口的120长度上限');
  const h = await family(t, { member: { root, agentsFile, agents: [{
    id: 'source-side', displayName: '源副窗', workspace: 'seat', transport: 'local',
    runner: 'exec', exec: { command: process.execPath }, localMcp: false,
    homeIdentity: { id: 'home-side', name: '源副窗', aliases: [] },
    side: { parent: 'member-window', branch, parentThread: parent, collected: false },
  }] } });
  const a = project(h.peer), b = project(h.home);
  for (const home of [[h.peer, a], [h.home, b]]) {
    thread(home[0], parent, home[1]);
    thread(home[0], branch, home[1], { parent, kind: 'branch' });
  }
  const configFile = path.join(root, 'config.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces: h.peer.ctx.config.workspaces,
    agents: h.peer.ctx.agents }), { flag: 'wx' });
  fs.writeFileSync(configFile, JSON.stringify({ ...h.peer.ctx.config, port: h.peer.server.address().port }), { flag: 'wx' });
  const read = () => configLoader.load({ configFile, agentsFile, root });
  const before = read().agents.find(row => row.id === 'source-side');
  assert.equal(before.side.branch, branch, '迁移前通过同一权威读口确实读到旧名');
  assert.equal(before.side.parentThread, parent);
  const oldB = h.home.ctx.store.db.prepare('SELECT * FROM threads ORDER BY name').all();
  await board(h).run();
  const expected = { ...before.side, branch: `${branch} (1)`, parentThread: `${'🫧'.repeat(58)} (1)` };
  assert.equal(checkName(expected.parentThread).ok, true, '加尾巴后依旧符合真实线名规则');
  assert.deepEqual(h.peer.ctx.manager.get('source-side').side, expected, '真实窗口名册在搬完后使用新线名');
  assert.deepEqual(read().agents.find(row => row.id === 'source-side').side, expected, '从保存文件重新走配置入口读回新名');
  assert.deepEqual(h.home.ctx.store.db.prepare('SELECT * FROM threads WHERE name IN (?, ?) ORDER BY name').all(parent, branch), oldB, 'B 原线一个字段不变');
  assert.equal(h.peer.ctx.store.db.prepare('SELECT COUNT(*) n FROM threads').get().n, 0);
});
