'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { createWorkspaceBrain } = require('../src/lib/workspace-brain');
const { createBrainFavorites, LIMIT } = require('../src/lib/brain-favorites');
const { createBrainFavoritesRouter } = require('../src/routes/brain-favorites');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const { mouseConfigError } = require('../src/lib/window-entry');

const APP_TOKEN = 'brain-favorites-app-token';
const DEVICE_KEY = 'brain-favorites-device-key';

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-favorites-'));
  const directory = path.join(root, 'data');
  const claudeAccountsDir = path.join(root, 'claude-accounts');
  fs.mkdirSync(directory);
  fs.mkdirSync(path.join(claudeAccountsDir, 'acct-a'), { recursive: true });
  const loggedIn = { 'pi-one': true, 'pi-off': false, kiro: true };
  const hooks = { beforeList: null, failList: false };
  const login = {
    piWindowStartup() { return null; },
    acpWindowStartup() { return {}; },
    async listProviders() {
      if (hooks.failList) throw new Error('login probe broke');
      if (hooks.beforeList) {
        const during = hooks.beforeList;
        hooks.beforeList = null;
        await during();
      }
      return { providers: [
        { id: 'pi-one', name: 'Pi One', loggedIn: loggedIn['pi-one'], credential: 'api_key' },
        { id: 'pi-off', name: 'Pi Off', loggedIn: loggedIn['pi-off'], credential: 'api_key' },
        { id: 'kiro', name: 'Kiro', loggedIn: loggedIn.kiro, credential: 'kiro' },
        { id: 'claude', name: 'Claude', loggedIn: false, credential: 'claude',
          accounts: [{ id: 'acct-a', loggedIn: true, subscriptionType: 'pro' }] },
      ] };
    },
    async listModels(provider) {
      if (provider === 'pi-one') return [{ id: 'quick', name: 'Quick' }];
      if (provider === 'pi-off') return [{ id: 'slow', name: 'Slow' }];
      return [];
    },
  };
  const workspaceBrain = createWorkspaceBrain({
    rosterStore: { workspaces: [] },
    validateConfig: body => mouseConfigError(body, { claudeAccountsDir }),
    claudeAccountsDir, login, logbook: null,
  });
  const favorites = createBrainFavorites({ directory, workspaceBrain, say: () => {} });
  const switches = [];
  const windows = { one: {
    id: 'one', runner: 'pi', pi: { provider: 'pi-one', model: 'quick' }, permissions: 'ask', effort: 'high',
  } };
  const reply = { ok: true, status: 200, carried: 'continued', reason: null };
  const brainSwitch = { async switchManual(id, body) { switches.push({ id, body }); return reply; } };
  const applied = [];
  const appliedResult = { status: 200, body: { model: 'quick', restart: { queued: false } } };
  const applyWindowSettings = async (id, body) => { applied.push({ id, body }); return appliedResult; };
  const manager = {
    get: id => windows[id] || null,
    status: () => ({ one: { id: 'one', model: 'quick' } }),
    _say() {},
  };
  const scopedTokens = new ScopedTokenRegistry();
  const processToken = scopedTokens.create('one');
  const gate = createRequireToken({ loadToken: () => APP_TOKEN, scopedTokens,
    deviceKeys: { authenticate: token => (token === DEVICE_KEY ? { id: 'dev-1', name: '别的设备' } : null), trackConnection() {} } });
  const requireToken = (req, res, next) => { if (gate(req, res)) next(); };
  const app = express();
  app.use(express.json());
  app.use(requireToken);
  app.use(createBrainFavoritesRouter({
    favorites, workspaceBrain, brainSwitch, manager, applyWindowSettings, requireToken,
  }));
  const server = http.createServer(app);
  const ready = new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const call = async (method, route, body, token = APP_TOKEN) => {
    await ready;
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await response.json(); } catch { /* empty body */ }
    return { status: response.status, body: json };
  };
  const stored = () => JSON.parse(fs.readFileSync(file, 'utf8')).favorites;
  const file = path.join(directory, 'brain-favorites.json');
  return { root, directory, claudeAccountsDir, file, favorites, workspaceBrain, switches, applied,
    setReply: value => Object.assign(reply, value), setApplied: value => Object.assign(appliedResult, value),
    loggedIn, hooks, call, stored, processToken };
}

const PI_ONE = { runner: 'pi', provider: 'pi-one', model: 'quick' };
const PI_OFF = { runner: 'pi', provider: 'pi-off', model: 'slow' };
const CLAUDE = { runner: 'claude', provider: 'claude', model: 'claude-sonnet-4-6', account: 'acct-a' };

test('GET 每条带 id 和登录状态：没登录的不显示，hidden 说有几条暂不可用', async t => {
  const r = rig(t);
  assert.equal((await r.call('POST', '/api/brain-favorites', { brain: PI_ONE })).status, 200);
  assert.equal((await r.call('POST', '/api/brain-favorites', { brain: PI_OFF })).status, 200);
  assert.equal((await r.call('POST', '/api/brain-favorites', { brain: CLAUDE })).status, 200);

  const got = await r.call('GET', '/api/brain-favorites');
  assert.equal(got.status, 200);
  assert.deepEqual(got.body.favorites.map(row => row.brain), [PI_ONE, CLAUDE]);
  assert.equal(got.body.hidden, 1, 'Pi Off 没登录，暂时不显示');
  assert.ok(got.body.favorites.every(row => /^[0-9a-f]{12}$/.test(row.id)));
  assert.equal(new Set(got.body.favorites.map(row => row.id)).size, 2, 'id 互不相同');
  assert.deepEqual(got.body.candidates.map(row => row.provider), ['pi-one', 'kiro', 'claude']);
  assert.deepEqual(got.body.candidates[0].models, [{ id: 'quick', name: 'Quick' }]);
  assert.deepEqual(got.body.candidates.find(row => row.provider === 'claude').accounts, [{ id: 'acct-a', subscriptionType: 'pro' }]);
  assert.deepEqual(r.stored().map(row => row.brain), [PI_ONE, PI_OFF, CLAUDE], '没登录的那条表里照留');

  r.loggedIn['pi-off'] = true;
  const back = await r.call('GET', '/api/brain-favorites');
  assert.deepEqual(back.body.favorites.map(row => row.brain), [PI_ONE, PI_OFF, CLAUDE], '登录回来又出现，位置照旧');
  assert.equal(back.body.hidden, 0);
});

test('表存在数据目录里，新开一个实例读同一个目录，id 也还是那些', async t => {
  const r = rig(t);
  const added = await r.call('POST', '/api/brain-favorites', { brain: PI_ONE });
  const reopened = createBrainFavorites({ directory: r.directory, workspaceBrain: r.workspaceBrain });
  const read = reopened.read();
  assert.equal(read.ok, true);
  assert.deepEqual(read.favorites.map(row => row.brain), [PI_ONE]);
  assert.equal(read.favorites[0].id, added.body.id);
});

test('POST 一次加一条，已经在表里的原样 200、id 不变、表不动', async t => {
  const r = rig(t);
  const first = await r.call('POST', '/api/brain-favorites', { brain: PI_ONE });
  assert.equal(first.status, 200);
  const again = await r.call('POST', '/api/brain-favorites', { brain: { ...PI_ONE } });
  assert.equal(again.status, 200);
  assert.equal(again.body.id, first.body.id);
  assert.deepEqual(r.stored().map(row => row.brain), [PI_ONE]);

  const extra = await r.call('POST', '/api/brain-favorites', { brain: { ...PI_ONE, effort: 'high' } });
  assert.equal(extra.status, 400, 'effort 不进常用表');
  const broken = await r.call('POST', '/api/brain-favorites', { brain: { runner: 'pi', provider: '', model: 'x' } });
  assert.equal(broken.status, 400);
  assert.equal(broken.body.code, 'invalid_brain');
  assert.equal((await r.call('POST', '/api/brain-favorites', {})).status, 400);
  assert.equal((await r.call('POST', '/api/brain-favorites', { brain: PI_ONE, carry: 'handoff' })).status, 400);
  assert.deepEqual(r.stored().map(row => row.brain), [PI_ONE]);
});

test('DELETE 只删点名的那个 id，不在表里 404 not_favorite', async t => {
  const r = rig(t);
  const one = await r.call('POST', '/api/brain-favorites', { brain: PI_ONE });
  const off = await r.call('POST', '/api/brain-favorites', { brain: PI_OFF });
  const gone = await r.call('DELETE', `/api/brain-favorites/${one.body.id}`);
  assert.equal(gone.status, 200);
  assert.equal(gone.body.deleted, one.body.id);
  assert.deepEqual(r.stored().map(row => row.brain), [PI_OFF], '没点名的那条还在');
  assert.equal(r.stored()[0].id, off.body.id);
  const missing = await r.call('DELETE', `/api/brain-favorites/${one.body.id}`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'not_favorite');
});

test('两扇窗各加各的：一扇窗删它那条，另一扇窗刚加的、没登录的都丢不了', async t => {
  const r = rig(t);
  const off = await r.call('POST', '/api/brain-favorites', { brain: PI_OFF });
  await r.call('GET', '/api/brain-favorites');
  const other = await r.call('POST', '/api/brain-favorites', { brain: CLAUDE });
  assert.equal((await r.call('DELETE', `/api/brain-favorites/${other.body.id}`)).status, 200);
  assert.deepEqual(r.stored().map(row => row.brain), [PI_OFF], '别的窗口没碰过的那条照留');
  assert.equal(r.stored()[0].id, off.body.id);
});

test('12 条按磁盘总表算：没登录的那条也占一格，满了 409 只有 error 和 code', async t => {
  const r = rig(t);
  for (let at = 0; at < LIMIT - 1; at += 1) {
    assert.equal((await r.call('POST', '/api/brain-favorites', { brain: { runner: 'pi', provider: 'pi-one', model: `m${at}` } })).status, 200);
  }
  assert.equal((await r.call('POST', '/api/brain-favorites', { brain: PI_OFF })).status, 200);
  assert.equal(r.stored().length, LIMIT);
  const visible = await r.call('GET', '/api/brain-favorites');
  assert.equal(visible.body.favorites.length, LIMIT - 1, '表里那一条没登录，显示 11 条');
  assert.equal(visible.body.hidden, 1);

  const full = await r.call('POST', '/api/brain-favorites', { brain: CLAUDE });
  assert.equal(full.status, 409);
  assert.deepEqual(Object.keys(full.body).sort(), ['code', 'error']);
  assert.equal(full.body.code, 'favorites_full');
  assert.equal(r.stored().length, LIMIT);

  const already = await r.call('POST', '/api/brain-favorites', { brain: PI_OFF });
  assert.equal(already.status, 200, '已经在表里的照旧 200，满不影响');
});

test('文件坏了 GET 回错不回空表，加一条照写新的盖掉', async t => {
  const r = rig(t);
  fs.writeFileSync(r.file, '{ not json');
  const got = await r.call('GET', '/api/brain-favorites');
  assert.equal(got.status, 500);
  assert.equal(got.body.code, 'brain_favorites_unreadable');
  const added = await r.call('POST', '/api/brain-favorites', { brain: PI_ONE });
  assert.equal(added.status, 500);
  assert.equal(added.body.code, 'brain_favorites_unreadable');
});

test('switch 只认表里的那几个模型；同家只差型号走设置那段，跨家走换脑', async t => {
  const r = rig(t);
  assert.equal((await r.call('POST', '/api/brain-favorites', { brain: PI_ONE })).status, 200);
  assert.equal((await r.call('POST', '/api/brain-favorites', { brain: CLAUDE })).status, 200);

  const outside = await r.call('POST', '/api/agents/one/brain-favorites/switch',
    { brain: { runner: 'pi', provider: 'pi-one', model: 'not-saved' } });
  assert.equal(outside.status, 404);
  assert.equal(outside.body.code, 'not_favorite');
  assert.deepEqual(r.switches, []);
  assert.deepEqual(r.applied, []);

  const same = await r.call('POST', '/api/agents/one/brain-favorites/switch', { brain: PI_ONE });
  assert.equal(same.status, 200);
  assert.equal(same.body.via, 'settings');
  assert.deepEqual(r.applied, [{ id: 'one', body: { model: 'quick' } }], '同一家只差型号：走 PATCH settings 那段');
  assert.deepEqual(r.switches, []);

  const across = await r.call('POST', '/api/agents/one/brain-favorites/switch', { brain: CLAUDE, carry: 'transcribe' });
  assert.equal(across.status, 200);
  assert.deepEqual(across.body.brainSwitch, { carried: 'continued', reason: null });
  assert.equal(r.switches.length, 1);
  assert.equal(r.switches[0].body.carry, 'transcribe');
  assert.equal(r.switches[0].body.model, 'claude-sonnet-4-6');
  assert.equal(r.switches[0].body.claudeHome, path.join(r.claudeAccountsDir, 'acct-a'), '账号照目标模型给');
  assert.deepEqual(r.switches[0].body.permissions, 'ask');
  assert.deepEqual(r.switches[0].body.effort, 'high');

  const missing = await r.call('POST', '/api/agents/nope/brain-favorites/switch', { brain: CLAUDE });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, 'unknown agent');
});

test('switch 忙就原样转出 409；设置那段出错也原样转出，不吞成 200', async t => {
  const r = rig(t);
  assert.equal((await r.call('POST', '/api/brain-favorites', { brain: PI_ONE })).status, 200);
  assert.equal((await r.call('POST', '/api/brain-favorites', { brain: CLAUDE })).status, 200);
  r.setReply({ ok: false, status: 409, body: { error: 'agent is busy', code: 'agent_busy' } });
  const busy = await r.call('POST', '/api/agents/one/brain-favorites/switch', { brain: CLAUDE });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'agent_busy');
  r.setApplied({ status: 409, body: { error: '读取型号期间窗口设置已变化，请刷新后重试。' } });
  const raced = await r.call('POST', '/api/agents/one/brain-favorites/switch', { brain: PI_ONE });
  assert.equal(raced.status, 409);
  assert.equal(raced.body.via, undefined);
});

test('已保存的账号目录不在了：那条只是暂不显示，别的收藏照常读、照常加', async t => {
  const r = rig(t);
  fs.writeFileSync(r.file, JSON.stringify({ version: 2, favorites: [
    { id: 'gone-acct', brain: { ...CLAUDE, account: 'acct-gone' } },
    { id: 'ok-one', brain: PI_ONE },
  ] }));
  const got = await r.call('GET', '/api/brain-favorites');
  assert.equal(got.status, 200);
  assert.deepEqual(got.body.favorites.map(row => row.id), ['ok-one']);
  assert.equal(got.body.hidden, 1);
  const added = await r.call('POST', '/api/brain-favorites', { brain: PI_OFF });
  assert.equal(added.status, 200);
  assert.deepEqual(r.stored().map(row => row.id), ['gone-acct', 'ok-one', added.body.id]);
});

test('读登录清单期间表被改了：列表和隐藏数来自同一份表，不是一旧一新', async t => {
  const r = rig(t);
  const one = await r.call('POST', '/api/brain-favorites', { brain: PI_ONE });
  const off = await r.call('POST', '/api/brain-favorites', { brain: PI_OFF });
  r.hooks.beforeList = () => fs.writeFileSync(r.file, JSON.stringify({ version: 2, favorites: [
    { id: one.body.id, brain: PI_ONE },
  ] }));
  const got = await r.call('GET', '/api/brain-favorites');
  assert.deepEqual(got.body.favorites.map(row => row.id), [one.body.id]);
  assert.equal(got.body.hidden, 1, '隐藏数照读到的这份表算；重读一遍会把删掉的那条算漏成 0');
  assert.equal(r.stored().length, 1);
});

test('满表 409 不碰登录清单：读不读得到都一样，只回 error 和 code', async t => {
  const r = rig(t);
  for (let at = 0; at < LIMIT; at += 1) {
    assert.equal((await r.call('POST', '/api/brain-favorites', { brain: { runner: 'pi', provider: 'pi-one', model: `m${at}` } })).status, 200);
  }
  r.hooks.failList = true;
  const full = await r.call('POST', '/api/brain-favorites', { brain: CLAUDE });
  assert.equal(full.status, 409);
  assert.deepEqual(Object.keys(full.body).sort(), ['code', 'error']);
  assert.equal(full.body.code, 'favorites_full');
  assert.equal(r.stored().length, LIMIT);
});

test('所有口只有她的令牌进得去：小机令牌、别的设备钥匙都被挡在外面', async t => {
  const r = rig(t);
  assert.equal((await r.call('POST', '/api/brain-favorites', { brain: PI_ONE })).status, 200);
  const id = r.stored()[0].id;
  assert.equal((await r.call('GET', '/api/brain-favorites', undefined, undefined)).status, 200, '本机不带令牌照旧能进');
  const probes = [
    ['GET', '/api/brain-favorites', undefined],
    ['POST', '/api/brain-favorites', { brain: CLAUDE }],
    ['DELETE', `/api/brain-favorites/${id}`, undefined],
    ['POST', '/api/agents/one/brain-favorites/switch', { brain: PI_ONE }],
  ];
  for (const [method, route, body] of probes) {
    assert.equal((await r.call(method, route, body, r.processToken)).status, 403, `${method} ${route} 放进了小机令牌`);
    assert.equal((await r.call(method, route, body, DEVICE_KEY)).status, 403, `${method} ${route} 放进了别的设备的钥匙`);
  }
  assert.deepEqual(r.stored().map(row => row.brain), [PI_ONE]);
});