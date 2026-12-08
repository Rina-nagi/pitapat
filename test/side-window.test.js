const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// 收窗先记下开始时刻（collectAt），回来再看交接文件的修改时刻是不是更晚，更晚才算这一窗写的。
// Windows 上文件的修改时刻和 Date.now() 不是同一个精度的钟，刚写出来的文件可能不晚于开始时刻，
// 被当成旧交接。假的「写交接」写完把修改时刻摆到明确晚于开始时刻的那一侧（真用时写一份要好几秒，
// 碰不到这个窗口）。
function stampAfterCollect(file) {
  const at = new Date(Date.now() + 1000);
  fs.utimesSync(file, at, at);
}
const { EventEmitter } = require('node:events');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { createRosterStore } = require('../src/lib/roster-store');
const { createSideWindows, sideDisplayName, homeIdFor } = require('../src/lib/side-window');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const HomeDelivery = require('../src/lib/HomeDelivery');
const { normalizeAgent, expandTilde } = require('../src/config');
const { buildWindowEntry } = require('../src/lib/window-entry');
const { createThread } = require('../src/lib/thread-create');
const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
const http = require('node:http');
const express = require('express');
const { createSideWindowsRouter } = require('../src/routes/side-windows');
const HandoffPrewrite = require('../src/lib/handoff-prewrite');
const WashFailure = require('../src/lib/wash-failure');
require('./clean-caller-env');

function seedThreads(db) {
  db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('压缩和换窗','tester','building','把换窗做好','',NULL,'mousecrew','main','','')`).run();
  db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('阿福 · 压缩和换窗','tester','building','分支目标','接着写测试',NULL,'mousecrew','branch','压缩和换窗','')`).run();
  db.prepare(`INSERT INTO thread_plan (thread_name, idx, done, text) VALUES ('阿福 · 压缩和换窗',1,1,'读合同')`).run();
  db.prepare(`INSERT INTO thread_plan (thread_name, idx, done, text) VALUES ('阿福 · 压缩和换窗',2,0,'写实现')`).run();
  db.prepare(`INSERT INTO thread_log (thread_name, who, what) VALUES ('阿福 · 压缩和换窗','tester','开工了')`).run();
}

function rig(t, { roster, workspaces, home = null, onCollect = null, threadFail = null, pending = null, delivery = null,
  collectTimeoutMs = 50 } = {}) {
  const rigOptions = { threadFail };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-window-'));
  cleanupDirs.push(dir);
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }, null, 2));

  const store = open(path.join(dir, 'test.db'));
  t.after(() => store.close());
  ensure(store.db);
  seedThreads(store.db);

  const registry = new Map();
  const sent = [];
  const registryById = (id) => registry.get(id) || null;
  const manager = Object.assign(new EventEmitter(), {
    get: registryById,
    list: () => [...registry.values()],
    add(cfg) { if (registry.has(cfg.id)) return false; registry.set(cfg.id, cfg); return true; },
    rename(id, cfg) {
      const old = registry.get(id);
      if (!old) return false;
      if (old._rt) cfg._rt = old._rt;
      registry.set(id, cfg);
      return true;
    },
    runtime(id) { return registryById(id)?._rt || null; },
    _prewrites: new Map(),
    discardHandoffPrewrite(id, reason, options) { return this._prewrites.get(id)?.discard(reason, options) || false; },
    prepareOrderResume() {},
    recordOrder() {},
    sendBackgroundMessage(id, message, opts) {
      sent.push({ id, message, opts });
      return Promise.resolve({ text: '' });
    },
    _sent: sent,
    _setRuntime(id, rt) {
      registry.get(id)._rt = { state: 'idle', proc: {}, currentJob: null,
        backgroundTaskCount: () => 0, _backgroundWakePending: false, _backgroundTurn: null,
        _claudeFollowupsPending: [], ...rt };
    },
    _clearRuntime(id) { delete registry.get(id)._rt; },
  });

  const identity = { replace() {} };
  const workspace = { refresh() {} };
  const config = { workspaces: JSON.parse(JSON.stringify(workspaces || [])) };
  const rosterStore = createRosterStore({
    manager, identity, workspace, config, roster, agentsFile,
  });

  const fired = [];
  const timers = {
    // Wrap the real timer so the module's unref() is exercised for real: the
    // assertion that the handle is unref'd goes red if unref is ever dropped.
    // clearTimeout clears for real too so a mutant that drops unref cannot
    // keep the test process alive on the hour-long handle.
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); h.fn = fn; fired.push(h); return h; },
    clearTimeout: (h) => { h.cleared = true; clearTimeout(h); },
  };
  t.after(() => { for (const h of fired) clearTimeout(h); });
  const logs = [];
  const logbook = { append: (e) => logs.push(e.text) };

  const homeRequests = [];
  const homeBridge = home ? {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    ...(delivery ? { delivery } : pending ? { delivery: { hasPending: (id) => pending.has(id) } } : {}),
    async requestData(method, endpoint, body) {
      homeRequests.push({ method, endpoint, body });
      const url = new URL(endpoint, 'http://fixture');
      return home(method, url.pathname.startsWith('/api/threads/') ? url.pathname : endpoint, body);
    },
  } : null;

  const projectRegistry = { find: (id) => ({ id }), records: () => [] };
  const threadCalls = [];
  const subject = createSideWindows({ manager, rosterStore, store, homeBridge, logbook, timers, collectTimeoutMs, onCollect,
    createThread: (input) => {
      threadCalls.push(input);
      if (rigOptions.threadFail?.()) throw new Error('branch create failed');
      return createThread({ store, config: projectRegistry, input });
    } });
  const sides = { ...subject, async open({ workspaceId, parentId, parentThread, branch, orderRefs }) {
    const space = rosterStore.workspaces.find((item) => item.id === workspaceId);
    if (!space) return { ok: false, status: 404, error: 'unknown workspace' };
    if (space.mouse) return subject.open({ entry: { workspace: workspaceId }, orderRefs });
    const parent = rosterStore.roster.find((agent) => agent.id === parentId);
    if (!parent || parent.workspace !== workspaceId) {
      return { ok: false, status: 404, error: 'unknown parent window in this workspace' };
    }
    const id = crypto.randomUUID();
    const displayName = sideDisplayName(parent.displayName || parent.id, parentThread);
    const next = buildWindowEntry({ workspace: space, body: { displayName }, id });
    for (const key of Object.keys(parent)) {
      if (['id', 'displayName', 'aliases', 'workspace', 'side', 'pi', 'homeIdentity'].includes(key)) continue;
      next[key] = parent[key];
    }
    next.side = { parent: parentId, branch, parentThread, collected: false, resume: 'session' };
    if (parent.pi) next.pi = { ...parent.pi,
      sessionDir: path.join(expandTilde(next.workDir || space.workDir), '.mousecrew', 'sessions', id) };
    else delete next.pi;
    next.idleShutdown = false;
    if (parent.homeIdentity) next.homeIdentity = { id: homeIdFor(parent.homeIdentity.id, id), aliases: [displayName] };
    return subject.open({ entry: next, orderRefs });
  } };
  return { sides, store, manager, rosterStore, agentsFile, sent, fired, logs, homeRequests, dir, threadCalls };
}

const PARENT = {
  id: 'main-window', displayName: '阿福', workspace: 'ws', transport: 'local',
  runner: 'pi', permissions: 'never', localMcp: false, kimiCu: false,
  model: 'gpt-5', effort: 'high', contextLimit: 150_000, autoCompact: true,
  autoWash: { enabled: true, by: 'tokens', limit: 200_000 },
  idleTimeoutMs: 30_000, repos: ['app'],
  pi: {
    provider: 'anthropic', model: 'claude-x', env: { HTTP_PROXY: 'http://p:1' },
    command: ['pi-custom'], extensions: ['ext-a'], args: ['--flag'],
    sessionDir: '/tmp/w/.mousecrew/sessions/main-window',
  },
  homeIdentity: { id: 'tester', aliases: ['阿福'] },
};

function rosterOf(agentsFile) {
  return JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents;
}

test('opening a side window clones the parent config minus the window-specific keys', async (t) => {
  const { sides, rosterStore, manager, agentsFile } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const result = await sides.open({
    workspaceId: 'ws', parentId: 'main-window', parentThread: '压缩和换窗', branch: '阿福 · 压缩和换窗',
  });
  const raw = rosterStore.roster.find((a) => a.id === result.id);
  const onDisk = rosterOf(agentsFile).find((a) => a.id === result.id);
  assert.deepEqual(raw.side, onDisk.side, 'the roster on disk carries the side record');
  assert.equal(result.status, 201);
  assert.ok(raw);
  assert.equal(raw.displayName, '阿福 · 压缩和换窗');
  assert.deepEqual(raw.side, {
    parent: 'main-window', branch: '阿福 · 压缩和换窗',
    parentThread: '压缩和换窗', collected: false, resume: 'session',
  });
  // Copied verbatim from the parent: env and the whole pi config travel.
  assert.equal(raw.pi.env.HTTP_PROXY, 'http://p:1');
  assert.deepEqual(raw.pi.command, ['pi-custom']);
  assert.equal(raw.autoWash.limit, 200_000);
  assert.equal(raw.permissions, 'never');
  assert.equal(raw.contextLimit, 150_000);
  assert.deepEqual(raw.repos, ['app']);
  // Replaced, not copied: id, name, sessionDir, home identity, the side record.
  assert.notEqual(raw.id, PARENT.id);
  assert.notEqual(raw.pi.sessionDir, '/tmp/w/.mousecrew/sessions/main-window');
  assert.match(raw.pi.sessionDir, /main-window|sessions/);
  assert.equal(raw.homeIdentity.id, `tester-s${result.id.replaceAll('-', '').slice(0, 8)}`);
  assert.deepEqual(raw.homeIdentity.aliases, ['阿福 · 压缩和换窗']);
  assert.equal(raw.idleShutdown, false, 'the side module owns the hour');
  assert.ok(manager.get(result.id));
});

test('name truncates at the holder width keeping the parent whole', async () => {
  const long = 'x'.repeat(80);
  const name = sideDisplayName('阿福', long);
  assert.equal([...name].length, 64);
  assert.equal(name.startsWith('阿福 · '), true);
  assert.equal(/[ ·—-]$/.test(name), false);
  assert.equal(sideDisplayName('阿福', '短'), '阿福 · 短');
});

test('home id derivation stays inside the id alphabet', () => {
  const id = homeIdFor('tester', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  assert.equal(id, 'tester-saaaaaaaa');
  assert.match(id, /^[a-z][a-z0-9_-]{0,63}$/);
});

test('locked workspace, limit, and branch reuse behave', async (t) => {
  const { sides, rosterStore } = rig(t, {
    roster: [PARENT],
    workspaces: [
      { id: 'ws', displayName: 'W', workDir: '/tmp/w', sideLimit: 1 },
      { id: 'locked', displayName: 'L', workDir: '/tmp/l', mouse: {
        displayName: 'Watcher', runner: 'pi',
        pi: { provider: 'anthropic', model: 'm', extensions: [], args: [] },
      } },
    ],
  });
  const locked = await sides.open({ workspaceId: 'locked', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  assert.equal(locked.status, 409, 'locked workspace refuses side windows');
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b1' });
  assert.equal(first.status, 201);
  const second = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b2' });
  assert.equal(second.status, 409);
  assert.equal(second.code, 'thread_taken', 'one branch per main thread per parent (C-008)');
  const full = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'n', branch: 'b2' });
  assert.equal(full.status, 409);
  assert.equal(full.code, 'side_limit');
  const again = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b1' });
  assert.equal(again.status, 200);
  assert.equal(again.id, first.id, 'one branch, one side window');

  // A collected side no longer counts against the limit.
  const raw = rosterStore.roster.find((a) => a.id === first.id);
  raw.side.collected = true;
  const third = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm2', branch: 'b3' });
  assert.equal(third.status, 201);
});

test('a second branch under the same main thread is refused as thread_taken (C-008)', async (t) => {
  const { sides, rosterStore, store } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w', sideLimit: 3 }],
  });
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('b1','tester','building','','',NULL,'mousecrew','branch','m',''),
           ('b2','tester','building','','',NULL,'mousecrew','branch','m','')`).run();
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b1' });
  assert.equal(first.status, 201);
  const second = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b2' });
  assert.equal(second.status, 409, `one branch per thread per parent: ${JSON.stringify(second)}`);
  assert.equal(second.code, 'thread_taken');
  assert.equal(second.existingId, first.id);
  assert.equal(rosterStore.roster.filter((a) => a.side).length, 1,
    'the roster does not gain a second side window');
  assert.equal(store.db.prepare('SELECT holder FROM threads WHERE name=?').get('b2').holder, '',
    'the refused open does not write a holder');
});

test('a second branch under the same thread on a generic roster (no homeIdentity) is refused too (C-008)', async (t) => {
  const generic = { ...PARENT };
  delete generic.homeIdentity;
  const { sides, rosterStore, store } = rig(t, {
    roster: [generic],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w', sideLimit: 3 }],
  });
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b1' });
  assert.equal(first.status, 201);
  const second = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b2' });
  assert.equal(second.status, 409, `generic roster too: ${JSON.stringify(second)}`);
  assert.equal(second.code, 'thread_taken');
  assert.equal(second.existingId, first.id);
  assert.equal(rosterStore.roster.filter((a) => a.side).length, 1);
});

test('opening writes holder, sends the three-part briefing, arms the idle hour', async (t) => {
  const { sides, store, sent, fired } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const result = await sides.open({
    workspaceId: 'ws', parentId: 'main-window', parentThread: '压缩和换窗', branch: '阿福 · 压缩和换窗',
  });
  assert.equal(result.status, 201);
  assert.equal(store.db.prepare('SELECT holder FROM threads WHERE name=?').get('阿福 · 压缩和换窗').holder,
    result.displayName);
  const first = sent.find((m) => m.id === result.id);
  assert.ok(first);
  assert.equal(first.opts.showReply, true, 'the opening turn is visible');
  for (const needle of [
    '你是「阿福 · 压缩和换窗」',
    '【你这条分支线】阿福 · 压缩和换窗', '分支目标', '接着写测试', '开工了',
    '【主线】压缩和换窗', '把换窗做好',
    '【这条线上的单子】',
    'tester',
  ]) {
    assert.ok(first.message.includes(needle), `opening message missing: ${needle}`);
  }
  assert.equal(fired.length, 1, 'the idle timer is armed');
  assert.equal(fired[0].hasRef(), false,
    'the idle hour is unref\'d — a referenced hour would keep every live window process alive');
});

test('a held stopped side skips the idle-hour collection but still permits manual collection', async (t) => {
  const { sides, manager, rosterStore, fired } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const opened = await sides.open({
    workspaceId: 'ws', parentId: 'main-window', parentThread: '主线', branch: '停窗分支',
  });
  manager._setRuntime(opened.id, {
    state: 'stopped', proc: null, humanReviewHeld: () => true,
    status: () => ({ context: { tokens: 10_000 }, compactions: 0 }),
    stop() {},
  });

  fired[0].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rosterStore.roster.find(agent => agent.id === opened.id).side.collected, false);
  assert.equal(fired.length, 2, 'the idle hour is rearmed while human review is pending');

  await sides.collect(opened.id);
  assert.equal(rosterStore.roster.find(agent => agent.id === opened.id).side.collected, true,
    'manual collection keeps its existing path');
});

test('holder write failure still opens the side window', async (t) => {
  const { sides, logs, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
    home: (method) => { if (method === 'patch') throw new Error('home down'); return {}; },
  });
  const result = await sides.open({
    workspaceId: 'ws', parentId: 'main-window', parentThread: '压缩和换窗', branch: '阿福 · 压缩和换窗',
  });
  assert.equal(result.status, 201);
  assert.ok(sent.find((m) => m.id === result.id));
  assert.ok(logs.some((l) => l.includes('holder') && l.includes('失败')));
});

test('collect below the wash third keeps the session; past it writes the handoff flag', async (t) => {
  const { sides, manager, rosterStore, sent, logs } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b1' });
  const cfg = manager.get(first.id);
  const stopped = [];
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 10_000 }, compactions: 0 }),
    stop: () => stopped.push(first.id),
  });
  await sides.collect(first.id);
  const raw = rosterStore.roster.find((a) => a.id === first.id);
  assert.equal(raw.side.collected, true);
  assert.equal(raw.side.resume, 'session');
  assert.deepEqual(stopped, [first.id]);
  const collectMsg = sent.find((m) => m.id === first.id && m.message.includes('这个副窗要被收起来了'));
  assert.equal(collectMsg.opts.showReply, false, 'the collect turn stays hidden');
  assert.ok(collectMsg.message.includes('记一行「下一步」'));
  assert.ok(collectMsg.message.includes('不写交接'));
  assert.ok(!collectMsg.message.includes('handoff'), 'below the third there is no handoff path in the message');

  const second = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm2', branch: 'b2' });
  manager._setRuntime(second.id, {
    status: () => ({ context: { tokens: 80_000 }, compactions: 0 }),
    stop: () => {},
  });
  await sides.collect(second.id);
  // Past the third but nothing written: the record says session, not fresh.
  assert.equal(rosterStore.roster.find((a) => a.id === second.id).side.resume, 'session');
  const handoffMsg = sent.find((m) => m.id === second.id && m.message.includes('这个副窗要被收起来了'));
  assert.ok(handoffMsg.message.includes('handoff'), 'past the third the message carries the handoff path');
  assert.ok(logs.some((l) => l.includes('没有落成文件')), 'a missing handoff is logged, not claimed');

  // Past the third with the handoff actually written: fresh.
  const third = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm3', branch: 'b3' });
  const origSend = manager.sendBackgroundMessage;
  manager._setRuntime(third.id, {
    status: () => ({ context: { tokens: 80_000 }, compactions: 0 }),
    stop: () => {},
  });
  manager.sendBackgroundMessage = (id, message, opts) => {
    if (message.includes('这个副窗要被收起来了')) {
      const dir = path.join('/tmp/w', '.mousecrew', 'handoff', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'handoff.md'), 'AUDIT_SENTINEL handoff');
      stampAfterCollect(path.join(dir, 'handoff.md'));
      return Promise.resolve({ text: '' });
    }
    return origSend(id, message, opts);
  };
  await sides.collect(third.id);
  assert.equal(rosterStore.roster.find((a) => a.id === third.id).side.resume, 'fresh');
  manager.sendBackgroundMessage = origSend;
});

test('resume by session sends order states; resume fresh starts a new session with the handoff', async (t) => {
  const { sides, manager, rosterStore, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '压缩和换窗', branch: '阿福 · 压缩和换窗' });
  let newSessionCalls = 0;
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 5_000 } }),
    stop: () => {},
    beginSessionChange: () => 'tok',
    endSessionChange: () => {},
    newSession: () => { newSessionCalls += 1; return { previous: null }; },
  });
  await sides.collect(first.id);

  const r1 = await sides.resume({ id: first.id });
  assert.equal(r1.resumed, true);
  assert.equal(r1.mode, 'session');
  assert.equal(newSessionCalls, 0);
  assert.ok(sent.at(-1).message.includes('单子现在的状态'));
  assert.equal(sent.at(-1).opts.showReply, true, 'session resume is visible');

  // Second side, past the third with a written handoff: fresh resume.
  const second = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '另一条线', branch: 'other-branch' });
  manager._setRuntime(second.id, {
    status: () => ({ context: { tokens: 80_000 } }),
    stop: () => {},
    beginSessionChange: () => 'tok',
    endSessionChange: () => {},
    newSession: () => { newSessionCalls += 1; return { previous: null }; },
  });
  const origSend = manager.sendBackgroundMessage;
  manager.sendBackgroundMessage = (id, message, opts) => {
    if (id === second.id && message.includes('这个副窗要被收起来了')) {
      const dir = path.join('/tmp/w', '.mousecrew', 'handoff', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'handoff.md'), '> 会话 3 · 2026-10-31 01:00 ～ 2026-10-31 02:00 · 完整记录 /tmp/session.jsonl\nSENTINEL 交接正文');
      stampAfterCollect(path.join(dir, 'handoff.md'));
      return Promise.resolve({ text: '' });
    }
    return origSend(id, message, opts);
  };
  await sides.collect(second.id);
  manager.sendBackgroundMessage = origSend;
  const r2 = await sides.resume({ id: second.id });
  assert.equal(r2.mode, 'fresh');
  assert.equal(newSessionCalls, 1);
  assert.ok(sent.at(-1).message.includes('SENTINEL 交接正文'), 'the fresh resume message carries the handoff text');
  assert.equal(sent.at(-1).message.includes('> 会话 3'), false, 'the App header is not injected');
  assert.equal(sent.at(-1).message.includes('/tmp/session.jsonl'), false, 'the record path is not injected');
  assert.equal(sent.at(-1).opts.showReply, true, 'fresh resume is visible');
});

test('a Pi side collect stamps the header on the handoff it asked for; resume reads it stripped', async (t) => {
  const { sides, manager, rosterStore, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const recordFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'side-rec-')), 'session.jsonl');
  fs.writeFileSync(recordFile, '{}');
  const calls = [];
  const side = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b1' });
  manager._setRuntime(side.id, {
    status: () => ({ context: { tokens: 80_000 } }),
    stop: () => calls.push('stop'),
    currentSessionFile: () => { calls.push('record'); return recordFile; },
    sessionNumber: 7,
    sessionId: 'sid-1',
    listSessions: () => ({ sessions: [] }),
    beginSessionChange: () => 'tok', endSessionChange: () => {},
    newSession: () => ({ previous: null }),
  });
  let handoffPath;
  const origSend = manager.sendBackgroundMessage;
  manager.sendBackgroundMessage = (id, message, opts) => {
    if (id === side.id && message.includes('这个副窗要被收起来了')) {
      handoffPath = message.match(/存到 ([^\s\u3002]+)\u3002/)[1];
      fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
      fs.writeFileSync(handoffPath, 'MOU425 交接正文');
      stampAfterCollect(handoffPath);
      return Promise.resolve({ text: '' });
    }
    return origSend(id, message, opts);
  };
  await sides.collect(side.id);
  manager.sendBackgroundMessage = origSend;
  assert.equal(rosterStore.roster.find((a) => a.id === side.id).side.resume, 'fresh');
  assert.ok(handoffPath, 'the collect message names the path');
  const text = fs.readFileSync(handoffPath, 'utf8');
  const [firstLine, ...rest] = text.split('\n');
  assert.match(firstLine, /^> 会话 7 · \d{4}-\d{2}-\d{2} \d{2}:\d{2} ～ \d{4}-\d{2}-\d{2} \d{2}:\d{2} · 完整记录 /);
  assert.ok(firstLine.includes(recordFile), 'the header names the session record');
  assert.equal(rest.join('\n'), 'MOU425 交接正文', 'the body is the model\'s text, byte for byte');
  assert.deepEqual(calls.slice(0, 2), ['stop', 'record'], 'the record path is still readable after stop');

  const resumed = await sides.resume({ id: side.id });
  assert.equal(resumed.mode, 'fresh');
  assert.ok(sent.at(-1).message.includes('MOU425 交接正文'));
  assert.equal(sent.at(-1).message.includes('完整记录'), false, 'the next session never sees the header');
});

test('a Claude side collect never stamps the header', async (t) => {
  const claudeParent = { ...PARENT, id: 'main-claude', runner: 'claude', claude: { binary: 'claude' } };
  delete claudeParent.pi;
  const { sides, manager, rosterStore } = rig(t, {
    roster: [claudeParent],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  // A real record file in reach: if the stamp were not gated on the runner,
  // this handoff would get a header.
  const recordFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'side-rec-')), 'session.jsonl');
  fs.writeFileSync(recordFile, '{}');
  const side = await sides.open({ workspaceId: 'ws', parentId: 'main-claude', parentThread: 'm', branch: 'b1' });
  manager._setRuntime(side.id, {
    status: () => ({ context: { tokens: 80_000 } }),
    stop: () => {},
    currentSessionFile: () => recordFile,
    sessionNumber: 2,
    sessionId: 'claude-sid',
  });
  const origSend = manager.sendBackgroundMessage;
  manager.sendBackgroundMessage = (id, message, opts) => {
    if (id === side.id && message.includes('这个副窗要被收起来了')) {
      const handoffPath = message.match(/存到 ([^\s\u3002]+)\u3002/)[1];
      fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
      fs.writeFileSync(handoffPath, 'CLAUDE 交接正文');
      stampAfterCollect(handoffPath);
      return Promise.resolve({ text: '' });
    }
    return origSend(id, message, opts);
  };
  await sides.collect(side.id);
  manager.sendBackgroundMessage = origSend;
  const dir = path.join('/tmp/w', '.mousecrew', 'handoff', side.id);
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'CLAUDE 交接正文', 'claude handoffs keep the model\'s bytes');
  assert.equal(rosterStore.roster.find((a) => a.id === side.id).side.resume, 'fresh');
});

test('a failed stamp still collects: EISDIR temp path, fresh resume, one log line', async (t) => {
  const { sides, manager, rosterStore, sent, logs } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const recordFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'side-rec-')), 'session.jsonl');
  fs.writeFileSync(recordFile, '{}');
  const side = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b1' });
  manager._setRuntime(side.id, {
    status: () => ({ context: { tokens: 80_000 } }),
    stop: () => {},
    currentSessionFile: () => recordFile,
    beginSessionChange: () => 'tok', endSessionChange: () => {},
    newSession: () => ({ previous: null }),
  });
  const origSend = manager.sendBackgroundMessage;
  manager.sendBackgroundMessage = (id, message, opts) => {
    if (id === side.id && message.includes('这个副窗要被收起来了')) {
      const handoffPath = message.match(/存到 ([^\s\u3002]+)\u3002/)[1];
      fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
      fs.writeFileSync(handoffPath, 'PLAIN 交接正文');
      stampAfterCollect(handoffPath);
      // replaceWithHeader writes <path>.header first — a directory there makes
      // the write throw EISDIR deterministically, no permissions involved.
      fs.mkdirSync(`${handoffPath}.header`);
      return Promise.resolve({ text: '' });
    }
    return origSend(id, message, opts);
  };
  await sides.collect(side.id);
  manager.sendBackgroundMessage = origSend;
  assert.equal(rosterStore.roster.find((a) => a.id === side.id).side.resume, 'fresh');
  assert.ok(logs.some((l) => l.includes('盖抬头失败')), 'the failed stamp is logged, not thrown');
  const resumed = await sides.resume({ id: side.id });
  assert.equal(resumed.mode, 'fresh');
  assert.ok(sent.at(-1).message.includes('PLAIN 交接正文'), 'the unstamped handoff still resumes');
});

test('a side holding a discussing thread grows its branch on resume only after promotion', async (t) => {
  const { sides, store, manager, rosterStore } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('灵感线','ws','discussing','想法','',NULL,'app','main','','')`).run();
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '灵感线', branch: '灵感线' });
  assert.equal(first.ok, true, JSON.stringify(first));
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 5_000 } }),
    stop: () => {}, beginSessionChange: () => 'tok', endSessionChange: () => {},
    newSession: () => ({ previous: null }),
  });

  // Still discussing: resume holds the thread, no branch row appears.
  await sides.collect(first.id);
  const r1 = await sides.resume({ id: first.id });
  assert.equal(r1.resumed, true, JSON.stringify(r1));
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM threads WHERE parent='灵感线'`).get().n, 0,
    'no branch while the thread is still discussing');
  assert.equal(store.db.prepare(`SELECT holder FROM threads WHERE name='灵感线'`).get().holder,
    rosterStore.roster.find((a) => a.id === first.id).displayName,
    'the holder lands on the thread itself');

  // Promoted: the next resume grows the branch exactly once and re-points the side.
  store.db.prepare(`UPDATE threads SET status='building' WHERE name='灵感线'`).run();
  await sides.collect(first.id);
  const r2 = await sides.resume({ id: first.id });
  assert.equal(r2.resumed, true, JSON.stringify(r2));
  const grown = store.db.prepare(`SELECT name, kind, parent FROM threads WHERE parent='灵感线'`).all();
  assert.equal(grown.length, 1, 'promotion grows exactly one branch row');
  assert.equal(grown[0].kind, 'branch');
  const side = rosterStore.roster.find((a) => a.id === first.id);
  assert.equal(side.side.branch, grown[0].name, 'the roster row now names the grown branch');
  assert.equal(store.db.prepare(`SELECT holder FROM threads WHERE name=?`).get(grown[0].name).holder,
    side.displayName, 'the holder moves to the grown branch');

  // Building + already holding a branch: a later resume does not grow again.
  await sides.collect(first.id);
  const r3 = await sides.resume({ id: first.id });
  assert.equal(r3.resumed, true, JSON.stringify(r3));
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM threads WHERE parent='灵感线'`).get().n, 1,
    'no second branch row');
});

test('resume adopts the branch row already under the promoted thread instead of duplicating it', async (t) => {
  const { sides, store, manager, rosterStore } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('灵感线','ws','discussing','想法','',NULL,'app','main','','')`).run();
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '灵感线', branch: '灵感线' });
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 5_000 } }), stop: () => {},
    beginSessionChange: () => 'tok', endSessionChange: () => {}, newSession: () => ({ previous: null }),
  });
  // Promotion plus a branch row that already exists — written by another
  // opener, or left from before the promotion.
  store.db.prepare(`UPDATE threads SET status='building' WHERE name='灵感线'`).run();
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('已有分支','ws','building','','',NULL,'app','branch','灵感线','')`).run();
  await sides.collect(first.id);
  const r = await sides.resume({ id: first.id });
  assert.equal(r.resumed, true, JSON.stringify(r));
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM threads WHERE parent='灵感线'`).get().n, 1,
    'the existing branch row is adopted, not duplicated');
  assert.equal(rosterStore.roster.find((a) => a.id === first.id).side.branch, '已有分支',
    'the roster row names the adopted branch');
  assert.equal(store.db.prepare(`SELECT holder FROM threads WHERE name='灵感线'`).get().holder, '',
    'the holder leaves the main thread');
  assert.equal(store.db.prepare(`SELECT holder FROM threads WHERE name='已有分支'`).get().holder,
    rosterStore.roster.find((a) => a.id === first.id).displayName,
    'and lands on the adopted branch');
});

test('a failed branch grow still resumes holding the thread and retries next time', async (t) => {
  let fail = true;
  const { sides, store, manager, rosterStore, logs } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
    threadFail: () => fail,
  });
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('灵感线','ws','building','想法','',NULL,'app','main','','')`).run();
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '灵感线', branch: '灵感线' });
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 5_000 } }), stop: () => {},
    beginSessionChange: () => 'tok', endSessionChange: () => {}, newSession: () => ({ previous: null }),
  });
  await sides.collect(first.id);
  const r1 = await sides.resume({ id: first.id });
  assert.equal(r1.resumed, true, `resume must not fail on the grow: ${JSON.stringify(r1)}`);
  assert.equal(rosterStore.roster.find((a) => a.id === first.id).side.branch, '灵感线',
    'the side still holds the thread');
  assert.ok(logs.some((line) => line.includes('长分支失败')), 'the failed grow is logged');
  fail = false;
  await sides.collect(first.id);
  const r2 = await sides.resume({ id: first.id });
  assert.equal(r2.resumed, true);
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM threads WHERE parent='灵感线'`).get().n, 1,
    'the retry grows the branch');
});

test('a held side on an archived or finished thread still resumes, without growing a branch', async (t) => {
  for (const [status, archived] of [['archived', true], ['done', false]]) {
    const { sides, store, manager, rosterStore } = rig(t, {
      roster: [PARENT],
      workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
    });
    store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
      VALUES ('灵感线','ws','done','想法','',NULL,'app','main','','')`).run();
    if (archived) store.db.prepare(`UPDATE threads SET archived_at='2026-01-01' WHERE name='灵感线'`).run();
    const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '灵感线', branch: '灵感线' });
    assert.equal(first.ok, true, JSON.stringify(first));
    manager._setRuntime(first.id, {
      status: () => ({ context: { tokens: 5_000 } }), stop: () => {},
      beginSessionChange: () => 'tok', endSessionChange: () => {}, newSession: () => ({ previous: null }),
    });
    await sides.collect(first.id);
    const r = await sides.resume({ id: first.id });
    assert.equal(r.resumed, true, `${status}: resume still works — ${JSON.stringify(r)}`);
    assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM threads WHERE parent='灵感线'`).get().n, 0,
      `${status}: no branch row ever grows`);
    assert.equal(rosterStore.roster.find((a) => a.id === first.id).side.branch, '灵感线',
      `${status}: the side keeps holding the thread`);
  }
});

test('a failed holder read during collect keeps the row — it never clears another mouse', async (t) => {
  const threads = {
    '灵感线': { thread: '灵感线', owner: 'tester', status: '讨论中', kind: '主线', project: 'app', holder: '乙鼠 · 灵感线' },
  };
  let failGet = false;
  const home = async (method, endpoint, body) => {
    if (method === 'get' && endpoint.startsWith('/api/threads/')) {
      if (failGet) throw Object.assign(new Error('home unavailable'), { status: 503 });
      return threads[decodeURIComponent(endpoint.slice('/api/threads/'.length))] || null;
    }
    if (method === 'patch' && endpoint.startsWith('/api/threads/')) {
      const name = decodeURIComponent(endpoint.slice('/api/threads/'.length));
      threads[name].holder = body.holder;
      return { ok: true };
    }
    if (method === 'get' && endpoint.startsWith('/api/threads?')) return [];
    return {};
  };
  const { sides, manager, rosterStore, logs } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w',
      homeIdentity: { id: 'tester', aliases: ['阿福'] } }],
    home,
  });
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window',
    parentThread: '灵感线', branch: '灵感线' });
  assert.equal(first.ok, true, JSON.stringify(first));
  threads['灵感线'].holder = '乙鼠 · 灵感线'; // the other mouse wrote after my collect-time read would
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 0 } }), stop: () => {},
  });
  failGet = true;
  await sides.collect(first.id);
  assert.equal(threads['灵感线'].holder, '乙鼠 · 灵感线',
    'an unread holder row is left alone — unknown is not mine');
  assert.ok(logs.some((line) => line.includes('读 holder 失败')), 'the skipped clear is logged');
  assert.equal(rosterStore.roster.find((a) => a.id === first.id).side.collected, true);
});

test('an unreadable holder reply during collect keeps the row — home null is not thread-gone', async (t) => {
  const threads = {
    '灵感线': { thread: '灵感线', owner: 'tester', status: '讨论中', kind: '主线', project: 'app', holder: '乙鼠 · 灵感线' },
  };
  let blank = false;
  const home = async (method, endpoint, body) => {
    if (method === 'get' && endpoint.startsWith('/api/threads/')) {
      if (blank) return {}; // a reply the home adapter cannot read as a row
      return threads[decodeURIComponent(endpoint.slice('/api/threads/'.length))] || null;
    }
    if (method === 'patch' && endpoint.startsWith('/api/threads/')) {
      threads[decodeURIComponent(endpoint.slice('/api/threads/'.length))].holder = body.holder;
      return { ok: true };
    }
    if (method === 'get' && endpoint.startsWith('/api/threads?')) return [];
    return {};
  };
  const { sides, manager, logs } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w',
      homeIdentity: { id: 'tester', aliases: ['阿福'] } }],
    home,
  });
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window',
    parentThread: '灵感线', branch: '灵感线' });
  assert.equal(first.ok, true, JSON.stringify(first));
  threads['灵感线'].holder = '乙鼠 · 灵感线'; // the other mouse wrote after my open
  manager._setRuntime(first.id, { status: () => ({ context: { tokens: 0 } }), stop: () => {} });
  blank = true;
  await sides.collect(first.id);
  assert.equal(threads['灵感线'].holder, '乙鼠 · 灵感线',
    'an unreadable reply is a failed read — the other mouse’s holder stays');
  assert.ok(logs.some((line) => line.includes('读 holder 失败')), 'the skipped clear is logged');
});

test('a failed branch lookup does not POST a new branch — the side keeps the thread and retries later', async (t) => {
  const threads = {
    '灵感线': { thread: '灵感线', owner: 'tester', status: '施工中', kind: '主线', project: 'app', holder: '' },
  };
  let failBranches = true;
  const posts = [];
  const home = async (method, endpoint, body) => {
    if (method === 'get' && endpoint.startsWith('/api/threads?')) {
      if (failBranches) throw Object.assign(new Error('home unavailable'), { status: 503 });
      return [];
    }
    if (method === 'get' && endpoint.startsWith('/api/threads/')) {
      return threads[decodeURIComponent(endpoint.slice('/api/threads/'.length))] || null;
    }
    if (method === 'post' && endpoint === '/api/threads') {
      posts.push(body);
      threads[body.thread] = { ...body, status: '施工中', holder: body.holder || '' };
      return { ok: true, data: threads[body.thread] };
    }
    if (method === 'patch' && endpoint.startsWith('/api/threads/')) {
      threads[decodeURIComponent(endpoint.slice('/api/threads/'.length))].holder = body.holder;
      return { ok: true };
    }
    return {};
  };
  const { sides, manager, rosterStore, logs } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w',
      homeIdentity: { id: 'tester', aliases: ['阿福'] } }],
    home,
  });
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window',
    parentThread: '灵感线', branch: '灵感线' });
  assert.equal(first.ok, true, JSON.stringify(first));
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 5_000 } }), stop: () => {},
    beginSessionChange: () => 'tok', endSessionChange: () => {}, newSession: () => ({ previous: null }),
  });
  await sides.collect(first.id);
  const r1 = await sides.resume({ id: first.id });
  assert.equal(r1.resumed, true, `the resume still succeeds: ${JSON.stringify(r1)}`);
  assert.equal(posts.length, 0, 'no branch is created when the lookup itself failed');
  assert.equal(rosterStore.roster.find((a) => a.id === first.id).side.branch, '灵感线',
    'the side still holds the thread, not a made-up branch');
  assert.ok(logs.some((line) => line.includes('长分支失败')), 'the failed lookup is logged as a failed grow');
  failBranches = false;
  await sides.collect(first.id);
  const r2 = await sides.resume({ id: first.id });
  assert.equal(r2.resumed, true);
  assert.equal(posts.length, 1, 'the retry grows the branch for real');
});

test('an unreadable branch-list reply does not POST a new branch — the side keeps the thread', async (t) => {
  const threads = {
    '灵感线': { thread: '灵感线', owner: 'tester', status: '施工中', kind: '主线', project: 'app', holder: '' },
  };
  let blank = true;
  const posts = [];
  const home = async (method, endpoint, body) => {
    if (method === 'get' && endpoint.startsWith('/api/threads?')) {
      if (blank) return {}; // not a list and no threads array — an unreadable reply
      return [];
    }
    if (method === 'get' && endpoint.startsWith('/api/threads/')) {
      return threads[decodeURIComponent(endpoint.slice('/api/threads/'.length))] || null;
    }
    if (method === 'post' && endpoint === '/api/threads') {
      posts.push(body);
      threads[body.thread] = { ...body, status: '施工中', holder: body.holder || '' };
      return { ok: true, data: threads[body.thread] };
    }
    if (method === 'patch' && endpoint.startsWith('/api/threads/')) {
      threads[decodeURIComponent(endpoint.slice('/api/threads/'.length))].holder = body.holder;
      return { ok: true };
    }
    return {};
  };
  const { sides, manager, rosterStore, logs } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w',
      homeIdentity: { id: 'tester', aliases: ['阿福'] } }],
    home,
  });
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window',
    parentThread: '灵感线', branch: '灵感线' });
  assert.equal(first.ok, true, JSON.stringify(first));
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 5_000 } }), stop: () => {},
    beginSessionChange: () => 'tok', endSessionChange: () => {}, newSession: () => ({ previous: null }),
  });
  await sides.collect(first.id);
  const r1 = await sides.resume({ id: first.id });
  assert.equal(r1.resumed, true, `the resume still succeeds: ${JSON.stringify(r1)}`);
  assert.equal(posts.length, 0, 'an unreadable reply is a failed read, not an empty list');
  assert.equal(rosterStore.roster.find((a) => a.id === first.id).side.branch, '灵感线',
    'the side keeps holding the thread');
  assert.ok(logs.some((line) => line.includes('长分支失败')), 'the unreadable reply is logged as a failed grow');
  blank = false;
  await sides.collect(first.id);
  const r2 = await sides.resume({ id: first.id });
  assert.equal(r2.resumed, true);
  assert.equal(posts.length, 1, 'the retry grows the branch once the reply reads');
});

test('a failed roster commit cannot split memory and disk — both keep the old branch', async (t) => {
  const { sides, store, manager, rosterStore, agentsFile } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('灵感线','ws','building','想法','',NULL,'app','main','','')`).run();
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '灵感线', branch: '灵感线' });
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 5_000 } }), stop: () => {},
    beginSessionChange: () => 'tok', endSessionChange: () => {}, newSession: () => ({ previous: null }),
  });
  await sides.collect(first.id);
  const realCommit = rosterStore.commitRoster;
  rosterStore.commitRoster = () => { throw new Error('disk write failed'); };
  await assert.rejects(() => sides.resume({ id: first.id }), /disk write failed/);
  rosterStore.commitRoster = realCommit;
  assert.equal(manager.get(first.id).side.branch, '灵感线', 'the live copy keeps the thread');
  assert.equal(rosterStore.roster.find((a) => a.id === first.id).side.branch, '灵感线', 'the roster keeps the thread');
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents
    .find((a) => a.id === first.id).side.branch, '灵感线', 'the file keeps the thread');
  const retry = await sides.resume({ id: first.id });
  assert.equal(retry.resumed, true);
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM threads WHERE parent='灵感线'`).get().n, 1,
    'the retry still grows the branch after the failed commit');
});

test('two mice may hold the same discussing thread; collect only clears its own holder', async (t) => {
  const parent2 = { ...PARENT, id: 'main-window-2', displayName: '乙鼠', workspace: 'ws2',
    homeIdentity: { id: 'tester2', aliases: ['乙鼠'] } };
  const { sides, store, manager, rosterStore } = rig(t, {
    roster: [PARENT, parent2],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' },
      { id: 'ws2', displayName: '乙鼠', workDir: '/tmp/w2' }],
  });
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('灵感线','ws','discussing','想法','',NULL,'app','main','','')`).run();
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '灵感线', branch: '灵感线' });
  const second = await sides.open({ workspaceId: 'ws2', parentId: 'main-window-2', parentThread: '灵感线', branch: '灵感线' });
  assert.equal(first.ok && second.ok, true, `${JSON.stringify(first)} ${JSON.stringify(second)}`);
  assert.equal(store.db.prepare(`SELECT holder FROM threads WHERE name='灵感线'`).get().holder,
    '乙鼠 · 灵感线', 'the later holder overwrites');
  for (const id of [first.id, second.id]) manager._setRuntime(id, {
    status: () => ({ context: { tokens: 0 } }), stop: () => {},
  });
  // The earlier mouse collects: the holder belongs to the second window — keep it.
  await sides.collect(first.id);
  assert.equal(store.db.prepare(`SELECT holder FROM threads WHERE name='灵感线'`).get().holder,
    '乙鼠 · 灵感线', 'collect never clears another mouse\'s holder');
  await sides.collect(second.id);
  assert.equal(store.db.prepare(`SELECT holder FROM threads WHERE name='灵感线'`).get().holder, '',
    'its own holder is cleared');
});

test('self-use promotion moves the holder by PATCH — off the main thread, onto the grown branch', async (t) => {
  const threads = {
    '灵感线': { thread: '灵感线', owner: 'tester', status: '讨论中', kind: '主线', project: 'app', holder: '阿福 · 灵感线' },
  };
  const patches = [];
  const home = async (method, endpoint, body) => {
    if (method === 'get' && endpoint.startsWith('/api/threads?')) return [];
    if (method === 'get' && endpoint.startsWith('/api/threads/')) {
      return threads[decodeURIComponent(endpoint.slice('/api/threads/'.length))] || null;
    }
    if (method === 'post' && endpoint === '/api/threads') {
      threads[body.thread] = { thread: body.thread, owner: body.owner, kind: body.kind,
        parent: body.parent, project: body.project, status: '施工中', holder: body.holder || '' };
      return { ok: true, data: threads[body.thread] };
    }
    if (method === 'patch' && endpoint.startsWith('/api/threads/')) {
      const name = decodeURIComponent(endpoint.slice('/api/threads/'.length));
      threads[name].holder = body.holder;
      patches.push({ name, holder: body.holder });
      return { ok: true };
    }
    return {};
  };
  const { sides, manager } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w',
      homeIdentity: { id: 'tester', aliases: ['阿福'] } }],
    home,
  });
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window',
    parentThread: '灵感线', branch: '灵感线' });
  assert.equal(first.ok, true, JSON.stringify(first));
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 5_000 } }), stop: () => {},
    beginSessionChange: () => 'tok', endSessionChange: () => {}, newSession: () => ({ previous: null }),
  });
  threads['灵感线'].status = '施工中';
  await sides.collect(first.id);
  const grown = (await sides.resume({ id: first.id }));
  assert.equal(grown.resumed, true, JSON.stringify(grown));
  const branch = '阿福 · 灵感线';
  assert.ok(threads[branch], 'openBranch wrote the branch row upstream');
  assert.deepEqual(patches.filter((p) => p.holder === ''), [
    { name: '灵感线', holder: '' },
    { name: '灵感线', holder: '' },
  ], 'the collect read-then-clear, then the promotion clears the main thread');
  assert.deepEqual(patches.at(-1), { name: branch, holder: branch },
    'and the holder lands on the grown branch');
});

test('visible side-window work can take a home-group interjection; hidden collect work cannot', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-window-runtime-'));
  cleanupDirs.push(dir);
  const proc = createFakeProcess();
  const rt = new AgentRuntime(normalizeAgent({
    id: 'side', transport: 'local', runner: 'pi', workDir: dir,
    pi: { provider: 'anthropic', model: 'fixture', sessionDir: path.join(dir, 'sessions'), extensions: [], args: [] },
  }), { dataDir: dir, spawn: () => proc });
  t.after(() => rt.destroy());

  const visible = rt.send('opening', { source: 'background', showReply: true, caller: 'side-window' });
  proc.say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'side-session', isStreaming: false } });
  await new Promise((resolve) => setImmediate(resolve));
  proc.say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'opening' }] } });
  assert.equal(rt.canInterject({ source: 'home-group', caller: 'group:bridge' }), true);
  proc.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} } });
  proc.say({ type: 'agent_settled' });
  await visible;

  const hidden = rt.send('collect', { source: 'background', showReply: false, caller: 'side-window' });
  proc.say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'collect' }] } });
  assert.equal(rt.canInterject({ source: 'home-group', caller: 'group:bridge' }), false);
  proc.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} } });
  proc.say({ type: 'agent_settled' });
  await hidden;
});

test('idle state arms the hour, busy disarms it', async (t) => {
  const { sides, manager, rosterStore, fired } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  manager._setRuntime(opened.id, { state: 'idle', proc: {}, status: () => ({ context: {} }) });
  fired.length = 0;
  sides.onState({ agent: opened.id, state: 'busy' });
  assert.equal(fired.length, 0);
  sides.onState({ agent: opened.id, state: 'idle' });
  assert.equal(fired.length, 1);
  // An idle state with background work held behind it does NOT arm the clock.
  fired.length = 0;
  manager._setRuntime(opened.id, { state: 'idle', proc: {}, backgroundTaskCount: () => 1, status: () => ({ context: {} }) });
  sides.onState({ agent: opened.id, state: 'idle' });
  assert.equal(fired.length, 0, 'runtime idle is not just the state string');
});

test('idle means nothing is still waiting to reach the window: the life-and-death table', async (t) => {
  const pending = new Set();
  const { sides, manager } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
    home: () => ({ thread: 'x' }),
    pending,
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  const as = (rt) => { manager._setRuntime(opened.id, { status: () => ({ context: {} }), ...rt }); return sides.isIdleNow(opened.id); };

  assert.equal(as({ state: 'idle' }), true, 'idle with nothing held at home');
  assert.equal(as({ state: 'idle', queue: [{ text: 'next' }] }), true,
    'a job already in the runtime queue runs ahead of the collect note');
  pending.add(opened.id);
  assert.equal(as({ state: 'idle' }), false, 'the home bridge holds a message for it');
  assert.equal(as({ state: 'stopped', proc: null }), false,
    'a stopped window with a home delivery waiting is about to be woken');
  pending.delete(opened.id);
  assert.equal(as({ state: 'stopped', proc: null, queue: [{ text: 'held' }] }), true,
    'a stopped window with a held job still collects; the note lands after it');
  assert.equal(as({ state: 'stopped', proc: null }), true, 'stopped with nothing waiting at home is idle');
  assert.equal(as({ state: 'busy' }), false);
  assert.equal(as({ state: 'idle', backgroundTaskCount: () => 1 }), false);
  assert.equal(as({ state: 'idle', _backgroundWakePending: true }), false);
  assert.equal(as({ state: 'idle', _claudeFollowupsPending: [{}] }), false);
});

test('without a home bridge the idle check reads only the runtime', async (t) => {
  const { sides, manager } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  manager._setRuntime(opened.id, { state: 'idle', status: () => ({ context: {} }) });
  assert.equal(sides.isIdleNow(opened.id), true);
  manager._setRuntime(opened.id, { state: 'stopped', proc: null, status: () => ({ context: {} }) });
  assert.equal(sides.isIdleNow(opened.id), true);
});

test('an idle state with a home message waiting does not arm the hour; it arms once that is delivered', async (t) => {
  const pending = new Set();
  const { sides, manager, fired } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
    home: () => ({ thread: 'x' }),
    pending,
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  manager._setRuntime(opened.id, { state: 'idle', status: () => ({ context: {} }) });
  pending.add(opened.id);
  fired.length = 0;
  sides.onState({ agent: opened.id, state: 'idle' });
  assert.equal(fired.length, 0);
  pending.delete(opened.id);
  sides.onState({ agent: opened.id, state: 'idle' });
  assert.equal(fired.length, 1);
});

// The collect note is out; before it comes back the home bridge takes a
// message for the side (a real HomeDelivery: queued and selected both count).
// reads: the collect's order reads in call order — { rows } or { rows: 'fail' }
// (an unreadable reply), with an optional during(delivery, id, manager) that
// changes the world while that read is out. Without reads every order read is
// unreadable, as before.
async function collectWithNote(t, { reply = 'done', hold = null, reads = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-window-home-'));
  cleanupDirs.push(dir);
  const delivery = new HomeDelivery({ manager: { list: () => [], get: () => null, runtime: () => null },
    directory: dir, connected: () => false, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  const holder = { name: '' };
  const freed = [];
  const h = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
    home: (method, endpoint) => {
      const route = decodeURIComponent(endpoint);
      if (method === 'get' && route === '/api/threads/b') return { thread: 'b', holder: holder.name };
      if (method === 'get' && route === '/api/orders?brief=1&thread=m' && collecting && reads) {
        const step = reads[orderReads.length];
        orderReads.push(step);
        step?.during?.(delivery, sideId, h.manager);
        if (!step || step.rows === 'fail') return { thread: 'x' };
        return { orders: step.rows.map((row) => ({ thread: 'm', title: row.id, assignee: 'ws', ...row })) };
      }
      return { thread: 'x' };
    },
    delivery,
    onCollect: (id) => freed.push(id),
  });
  const orderReads = [];
  let collecting = false;
  const opened = await h.sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  const sideId = opened.id;
  holder.name = opened.displayName;
  const stopped = [];
  h.manager._setRuntime(opened.id, {
    status: () => ({ context: { tokens: 1_000 }, compactions: 0 }),
    stop: () => stopped.push(opened.id),
  });
  h.manager.sendBackgroundMessage = (id, message, opts) => {
    h.sent.push({ id, message, opts });
    if (!message.includes('这个副窗要被收起来了')) return Promise.resolve({ text: '' });
    hold?.(delivery, id, h.manager);
    if (reply === 'done') return Promise.resolve({ text: '' });
    if (reply === 'failed') return Promise.reject(new Error('turn failed'));
    return new Promise(() => {});   // never answers: the collect timeout decides
  };
  h.homeRequests.length = 0;
  const events = [];
  h.manager.on('side:collect', (event) => events.push(event));
  collecting = true;
  const answer = await h.sides.collect(opened.id);
  return {
    ...h, delivery, opened, stopped, freed, events, orderReads, answer,
    row: h.rosterStore.roster.find((a) => a.id === opened.id),
    holderCleared: h.homeRequests.some((r) => r.method === 'patch' && r.body?.holder === ''),
  };
}

const queueHomeMessage = (delivery, id) => delivery.queue.enqueue([{
  windowId: id, target: 'w', kind: 'group', content: 'APP-1 合了', queuedAt: new Date().toISOString(),
}]);
const handOverHomeMessage = (delivery, id) => delivery.selected.set(id, ['handing-over']);
// The note is still running when the collect timeout fires: the runtime is busy.
const noteStillRunning = (delivery, id, manager) => Object.assign(manager.runtime(id),
  { state: 'busy', currentJob: { text: 'the collect note' } });

function assertKeptAwake(kept) {
  assert.deepEqual(kept.stopped, [], 'the process is not stopped');
  assert.notEqual(kept.row.side.collected, true, 'the roster does not record a collect');
  assert.equal(kept.holderCleared, false, 'the thread holder stays');
  assert.deepEqual(kept.freed, [], 'no seat is handed back');
  assert.ok(kept.logs.some((l) => l.includes('这次不收') && l.includes(kept.opened.id.slice(0, 8))),
    'one line says which side stayed and why');
  assert.ok(!kept.logs.some((l) => l.startsWith('收副窗')), 'no collected line');
  assert.ok(!kept.logs.some((l) => l.includes('照收')), 'no line claims the collect went ahead');
  assert.equal(kept.events.filter((e) => e.agent === kept.opened.id && e.phase === 'start').length, 1,
    'side:collect start fires once');
  assert.equal(kept.fired.filter((h) => !h.cleared).length, 1, 'the idle hour starts over');
  assert.equal(kept.events.filter((e) => e.agent === kept.opened.id && e.phase === 'end').length, 1,
    'side:collect end still fires once');
  assert.equal(kept.answer.code, 'collect_deferred', 'kept awake after the note: the reply says it was not collected');
  assert.match(kept.answer.error, /这回没收/);
}

test('a home message that arrives while the side writes its collect note keeps it awake; without one it collects', async (t) => {
  const kept = await collectWithNote(t, { hold: queueHomeMessage });
  assertKeptAwake(kept);

  // Delivered, the turn done, idle again: the hour starts over.
  kept.delivery.queue.started(kept.delivery.queue.pending(kept.opened.id).map((item) => item.id));
  const armed = kept.fired.length;
  kept.sides.onState({ agent: kept.opened.id, state: 'idle' });
  assert.equal(kept.fired.length, armed + 1, 'the next idle arms the hour again');

  const control = await collectWithNote(t, {});
  assert.deepEqual(control.answer, { ok: true });
  assert.deepEqual(control.stopped, [control.opened.id]);
  assert.equal(control.row.side.collected, true);
  assert.equal(control.holderCleared, true);
  assert.deepEqual(control.freed, [control.opened.id]);
  assert.ok(!control.logs.some((l) => l.includes('这次不收')));
});

test('a home message already being handed over while the note is written keeps the side awake too', async (t) => {
  assertKeptAwake(await collectWithNote(t, { hold: handOverHomeMessage }));
});

test('a wash waiting on its prewrite holds the idle-hour collect; the hour rearms and collects once the session change ends', async (t) => {
  const { sides, manager, rosterStore, fired, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '主线', branch: '洗脸分支' });
  manager._setRuntime(opened.id, {
    state: 'idle', proc: {}, sessionChangeActive: true, humanReviewHeld: () => false,
    status: () => ({ context: { tokens: 10_000 }, compactions: 0 }),
    stop() { this.state = 'stopped'; this.proc = null; },
  });
  const runtime = manager.runtime(opened.id);
  const notesBefore = sent.length;
  const timersBefore = fired.length;

  fired.at(-1).fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rosterStore.roster.find(agent => agent.id === opened.id).side.collected, false);
  assert.equal(sent.length, notesBefore, 'no collect note is sent into a window that is mid session change');
  assert.equal(runtime.state, 'idle', 'the window is not stopped under the wash');
  assert.equal(fired.length, timersBefore + 1, 'the idle hour is rearmed');

  runtime.sessionChangeActive = false;
  await sides.collect(opened.id);
  assert.equal(rosterStore.roster.find(agent => agent.id === opened.id).side.collected, true,
    'the rearmed hour collects once the session change is over');
});

test('a session change that starts while the collect note is written keeps the side awake', async (t) => {
  const kept = await collectWithNote(t, {
    hold: (delivery, id, manager) => Object.assign(manager.runtime(id), { sessionChangeActive: true }),
  });
  assertKeptAwake(kept);
  assert.ok(kept.logs.some((l) => l.includes('换会话')), 'the line says it stayed for the session change');
});

for (const duplicate of [false, true]) test(`a collect that yields to a wash begun during its last order read leaves one live idle hour${duplicate ? ' though a second collect came meanwhile' : ''}, and that hour collects after a prewrite that failed without going idle`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collect-wash-rearm-'));
  cleanupDirs.push(dir);
  let reads = 0;
  let reachedFinalRead;
  let releaseFinalRead;
  let collected;
  const atFinalRead = new Promise(resolve => { reachedFinalRead = resolve; });
  const finalRead = new Promise(resolve => { releaseFinalRead = resolve; });
  const collectedOnce = new Promise(resolve => { collected = resolve; });
  let collecting = false;
  const h = rig(t, {
    roster: [PARENT], collectTimeoutMs: 2000, onCollect: id => collected(id),
    workspaces: [{ id: 'ws', displayName: 'W', workDir: dir }],
    home: (method, endpoint) => {
      if (collecting && method === 'get' && decodeURIComponent(endpoint) === '/api/orders?brief=1&thread=m') {
        if (++reads === 2) { reachedFinalRead(); return finalRead; }
        return { orders: [] };
      }
      return { thread: 'x' };
    },
  });
  const row = await h.sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  const proc = createFakeProcess();
  const rt = new AgentRuntime(normalizeAgent({
    id: row.id, transport: 'local', runner: 'pi', workDir: dir,
    pi: { provider: 'anthropic', model: 'fixture', sessionDir: path.join(dir, 'sessions'), extensions: [], args: [] },
  }), { dataDir: dir, spawn: () => proc });
  t.after(() => rt.destroy());
  h.manager.get(row.id)._rt = rt;
  const stateEvents = [];
  rt.on('state', event => { stateEvents.push(event.state); h.sides.onState(event); });
  const answer = text => {
    proc.say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } });
    proc.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} } });
    proc.say({ type: 'agent_settled' });
  };
  const opening = rt.send('opening', { source: 'background', showReply: true, caller: 'side-window' });
  proc.say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'side-session', isStreaming: false } });
  await new Promise(resolve => setImmediate(resolve));
  answer('opening');
  await opening;
  h.manager.sendBackgroundMessage = (id, message, opts) => {
    const turn = rt.send(message, { source: 'background', showReply: opts.showReply, caller: opts.caller });
    setImmediate(() => answer(message));
    return turn;
  };
  collecting = true;
  const attempt = h.sides.collect(row.id);
  await atFinalRead;
  const token = rt.beginSessionChange();
  assert.ok(token, 'a wash starts while the last order read is out');
  if (duplicate) await h.sides.collect(row.id);
  assert.equal(h.fired.filter(handle => !handle.cleared).length, 1, 'the hour armed when the note went idle is left running');
  releaseFinalRead({ orders: [] });
  await attempt;
  const statesBeforeRelease = stateEvents.length;
  assert.equal(rt.endSessionChange(token), true);
  assert.equal(stateEvents.length, statesBeforeRelease, 'the failed prewrite let go of the lock without a state event');
  assert.equal(h.rosterStore.roster.find(agent => agent.id === row.id).side.collected, false);
  assert.ok(h.logs.some(line => line.includes('途中它开始换会话了')));
  const live = h.fired.filter(handle => !handle.cleared);
  assert.equal(live.length, 1, 'one idle hour is left running');

  live[0].fn();
  assert.equal(await collectedOnce, row.id);
  assert.equal(h.rosterStore.roster.find(agent => agent.id === row.id).side.collected, true);
});

test('the hour armed by a resume that was rolled back retires when it fires on the collected side', async (t) => {
  const h = rig(t, { roster: [PARENT], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  const side = await h.sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '压缩和换窗', branch: '阿福 · 压缩和换窗' });
  h.manager._setRuntime(side.id, {
    state: 'stopped', proc: null, humanReviewHeld: () => false,
    status: () => ({ context: { tokens: 1_000 }, compactions: 0 }),
    stop() {},
  });
  await h.sides.collect(side.id);
  const armed = h.fired.length;
  assert.equal((await h.sides.prepare({ id: side.id })).ranResume, true);
  assert.equal(h.fired.length, armed + 1, 'the resume armed an idle hour');
  const hour = h.fired.at(-1);
  assert.equal(h.sides.undo(side.id), true);
  assert.equal(h.sides.list().find(row => row.id === side.id).side.collected, true);

  const sent = h.sent.length;
  hour.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.sent.length, sent, 'an already collected side does no work');
  assert.equal(hour.cleared, true, 'the spent hour is no longer registered once it fired');
});

test('a failed or timed-out collect note with a home message waiting keeps the side; timed out with nothing waiting still collects', async (t) => {
  assertKeptAwake(await collectWithNote(t, { reply: 'failed', hold: queueHomeMessage }));
  assertKeptAwake(await collectWithNote(t, { reply: 'timeout', hold: queueHomeMessage }));

  const late = await collectWithNote(t, { reply: 'timeout' });
  assert.deepEqual(late.stopped, [late.opened.id]);
  assert.equal(late.row.side.collected, true);
  assert.ok(late.logs.some((l) => l.includes('timeout，照收')));
});

test('a collect note still running at the timeout keeps the side awake; the process is not stopped', async (t) => {
  const busy = await collectWithNote(t, { reply: 'timeout', hold: noteStillRunning });
  assert.equal(busy.manager.runtime(busy.opened.id).currentJob?.text, 'the collect note',
    'the runtime was still on the note when the collect looked again');
  assertKeptAwake(busy);
  assert.ok(busy.logs.some((l) => l.includes('等它记「下一步」超时，窗口还在跑，这次不收')));
});

function assertCollected(done) {
  assert.deepEqual(done.stopped, [done.opened.id], 'the process is stopped');
  assert.equal(done.row.side.collected, true, 'the roster records the collect');
  assert.deepEqual(done.freed, [done.opened.id], 'the seat is handed back');
  assert.ok(done.logs.some((l) => l.startsWith('收副窗')), 'the collected line is written');
  assert.ok(!done.logs.some((l) => l.includes('这次不收')), 'no line says it stayed');
}

const runtimeAs = (fields) => (delivery, id, manager) => Object.assign(manager.runtime(id), fields);

// The moment right after the collect note (done / failed / timed out), before
// the process would be stopped: the window must be idle by the opening
// definition, or the collect stays its hand.
const STOP_ROWS = [
  { reply: 'done', at: 'idle with nothing waiting at home', collects: true },
  { reply: 'done', at: 'already on the next queued job', reason: '窗口还在忙',
    hold: runtimeAs({ state: 'busy', currentJob: { text: 'the next message' } }) },
  { reply: 'done', at: 'holding a queued home message', reason: '有消息排着要递给它', hold: queueHomeMessage },
  { reply: 'done', at: 'being handed a home message', reason: '有消息排着要递给它', hold: handOverHomeMessage },
  { reply: 'done', at: 'running a background task', reason: '窗口还在忙',
    hold: runtimeAs({ backgroundTaskCount: () => 1 }) },
  { reply: 'done', at: 'holding a background wake', reason: '窗口还在忙',
    hold: runtimeAs({ _backgroundWakePending: true }) },
  { reply: 'done', at: 'awaiting a Claude follow-up', reason: '窗口还在忙',
    hold: runtimeAs({ _claudeFollowupsPending: ['follow-up'] }) },
  { reply: 'done', at: 'stopped with no process', collects: true, hold: runtimeAs({ state: 'stopped', proc: null }) },
  { reply: 'failed', at: 'idle', collects: true },
  { reply: 'failed', at: 'restarting after its process exited (error)', reason: '窗口还在忙',
    hold: runtimeAs({ state: 'error' }) },
  { reply: 'failed', at: 'starting its process again', reason: '窗口还在忙', hold: runtimeAs({ state: 'starting' }) },
  { reply: 'timeout', at: 'still on the collect note', reason: '超时，窗口还在跑', hold: noteStillRunning },
  { reply: 'timeout', at: 'on a turn that went in after the opening check', reason: '超时，窗口还在跑',
    hold: runtimeAs({ state: 'busy', currentJob: { text: 'a message delivered after the opening check' } }) },
  { reply: 'timeout', at: 'waiting for a tool approval', reason: '超时，窗口还在跑',
    hold: runtimeAs({ state: 'waiting_approval', currentJob: { text: 'the collect note' } }) },
  { reply: 'timeout', at: 'idle though the note never answered', collects: true },
  { reply: 'timeout', at: 'stopped with no process', collects: true, hold: runtimeAs({ state: 'stopped', proc: null }) },
];

for (const row of STOP_ROWS) {
  test(`collect note ${row.reply}, the window ${row.at}: ${row.collects ? 'collects' : 'stays awake'}`, async (t) => {
    const result = await collectWithNote(t, { reply: row.reply, hold: row.hold || null });
    if (row.collects) {
      assertCollected(result);
      return;
    }
    assertKeptAwake(result);
    assert.ok(result.logs.some((l) => l.includes(row.reason) && l.includes('这次不收')), `the line says why: ${row.reason}`);
  });
}

// An order already on the thread when the collect opened (in review) must not
// hold it: only one that appears while the side writes its note does.
const IN_REVIEW = { id: 'ORD-1', status: 'submitted' };

test('an order already in review does not hold the collect; one that appears during the note does, whatever its status', async (t) => {
  const same = await collectWithNote(t, { reads: [{ rows: [IN_REVIEW] }, { rows: [IN_REVIEW] }] });
  assertCollected(same);
  assert.equal(same.orderReads.length, 2, 'the thread orders are read again after the note');

  const added = await collectWithNote(t, {
    reads: [{ rows: [IN_REVIEW] }, { rows: [IN_REVIEW, { id: 'ORD-2', status: 'in_progress' }] }],
  });
  assertKeptAwake(added);
  assert.ok(added.logs.some((l) => l.includes('收窗途中线上多了单（ORD-2）') && l.includes('这次不收')),
    'the line names only the new order');

  const landed = await collectWithNote(t, {
    reads: [{ rows: [IN_REVIEW] }, { rows: [IN_REVIEW, { id: 'ORD-3', status: 'closed' }] }],
  });
  assertKeptAwake(landed);
});

test('a failed order read on either side skips the new-order check and the collect goes ahead', async (t) => {
  const firstFailed = await collectWithNote(t, { reads: [{ rows: 'fail' }, { rows: [IN_REVIEW] }] });
  assertCollected(firstFailed);
  const secondFailed = await collectWithNote(t, { reads: [{ rows: [IN_REVIEW] }, { rows: 'fail' }] });
  assertCollected(secondFailed);
  assert.equal(secondFailed.orderReads.length, 2);
});

test('the second order read finishes before the idle check: a home message queued during it keeps the side', async (t) => {
  const kept = await collectWithNote(t, {
    reads: [{ rows: [IN_REVIEW] }, { rows: [IN_REVIEW], during: queueHomeMessage }],
  });
  assertKeptAwake(kept);
  assert.ok(kept.logs.some((l) => l.includes('有消息排着要递给它，这次不收')));
});

test('without a home bridge a collect note still running at the timeout keeps the side awake', async (t) => {
  const { sides, manager, rosterStore, logs } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  const stopped = [];
  manager._setRuntime(opened.id, {
    status: () => ({ context: { tokens: 1_000 }, compactions: 0 }),
    stop: () => stopped.push(opened.id),
  });
  manager.sendBackgroundMessage = (id, message) => {
    if (!message.includes('这个副窗要被收起来了')) return Promise.resolve({ text: '' });
    Object.assign(manager.runtime(id), { state: 'busy', currentJob: { text: 'the collect note' } });
    return new Promise(() => {});
  };
  await sides.collect(opened.id);
  assert.deepEqual(stopped, []);
  assert.notEqual(rosterStore.roster.find((a) => a.id === opened.id).side.collected, true);
  assert.ok(logs.some((l) => l.includes('超时，窗口还在跑，这次不收')));
});

// A real AgentRuntime over a fake pi process: when the note's turn settles the
// runtime is already idle (or already on the next queued job) by the time the
// collect looks again.
async function collectOnRealRuntime(t, { queueBehind = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-window-real-collect-'));
  cleanupDirs.push(dir);
  const h = rig(t, {
    roster: [PARENT], workspaces: [{ id: 'ws', displayName: 'W', workDir: dir }], collectTimeoutMs: 2000,
  });
  const opened = await h.sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  const proc = createFakeProcess();
  const rt = new AgentRuntime(normalizeAgent({
    id: opened.id, transport: 'local', runner: 'pi', workDir: dir,
    pi: { provider: 'anthropic', model: 'fixture', sessionDir: path.join(dir, 'sessions'), extensions: [], args: [] },
  }), { dataDir: dir, spawn: () => proc });
  t.after(() => rt.destroy());
  const answer = (text) => {
    proc.say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } });
    proc.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [], usage: {} } });
    proc.say({ type: 'agent_settled' });
  };
  const opening = rt.send('opening', { source: 'background', showReply: true, caller: 'side-window' });
  proc.say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'side-session', isStreaming: false } });
  await new Promise((resolve) => setImmediate(resolve));
  answer('opening');
  await opening;
  h.manager.get(opened.id)._rt = rt;
  h.manager.sendBackgroundMessage = (id, message, opts) => {
    const turn = rt.send(message, { source: 'background', showReply: opts.showReply, caller: opts.caller });
    if (message.includes('这个副窗要被收起来了')) {
      if (queueBehind) {
        rt.send('a message queued behind the note', { source: 'background', showReply: false, caller: 'test' })
          .catch(() => {});
      }
      setImmediate(() => answer(message));
    }
    return turn;
  };
  await h.sides.collect(opened.id);
  return { ...h, rt, opened, row: h.rosterStore.roster.find((a) => a.id === opened.id) };
}

test('on a real runtime, a collect note answered in time collects the idle side', async (t) => {
  const done = await collectOnRealRuntime(t);
  assert.equal(done.row.side.collected, true);
  assert.equal(done.rt.state, 'stopped', 'the real process was stopped');
  assert.ok(!done.logs.some((l) => l.includes('这次不收')));
});

test('on a real runtime, a job queued behind the collect note starts at once and keeps the side awake', async (t) => {
  const kept = await collectOnRealRuntime(t, { queueBehind: true });
  assert.notEqual(kept.row.side.collected, true);
  assert.equal(kept.rt.state, 'busy', 'the queued job is running, not stopped');
  assert.ok(kept.rt.currentJob, 'the runtime holds the queued job');
  assert.ok(kept.logs.some((l) => l.includes('窗口还在忙') && l.includes('这次不收')));
});

test('without a home bridge the collect never looks for home deliveries and still collects', async (t) => {
  const { sides, manager, rosterStore } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  const stopped = [];
  manager._setRuntime(opened.id, {
    status: () => ({ context: { tokens: 1_000 }, compactions: 0 }),
    stop: () => stopped.push(opened.id),
  });
  await sides.collect(opened.id);
  assert.deepEqual(stopped, [opened.id]);
  assert.equal(rosterStore.roster.find((a) => a.id === opened.id).side.collected, true);
});

test('home holder writes go through the bridge', async (t) => {
  const { sides, homeRequests } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
    home: () => ({ thread: 'x' }),
  });
  const result = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  assert.equal(result.status, 201);
  const patch = homeRequests.find((r) => r.method === 'patch' && r.endpoint === '/api/threads/b');
  assert.equal(patch.body.holder, result.displayName);
});

test('opening over the home bridge reads the three things from upstream', async (t) => {
  const { sides, sent, homeRequests } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
    home: (method, endpoint) => {
      const path = decodeURIComponent(endpoint);
      if (path === '/api/threads/阿福 · 压缩和换窗') {
        return { thread: '阿福 · 压缩和换窗', owner: 'tester', goal: '分支目标', next: '接着写测试',
          plan_items: [{ text: 'one', checked: true }], log: [{ who: 'tester', what: '开工了' }] };
      }
      if (path === '/api/threads/压缩和换窗') {
        return { thread: '压缩和换窗', owner: 'tester', goal: '把换窗做好' };
      }
      if (path === '/api/orders?brief=1&thread=压缩和换窗') {
        return { orders: [{ id: 'ORD-9', status: 'in_progress', title: '副窗', thread: '压缩和换窗' }] };
      }
      return {};
    },
  });
  const result = await sides.open({
    workspaceId: 'ws', parentId: 'main-window', parentThread: '压缩和换窗', branch: '阿福 · 压缩和换窗',
  });
  assert.equal(result.status, 201);
  const first = sent.find((m) => m.id === result.id);
  for (const needle of ['分支目标', '接着写测试', '开工了', '把换窗做好', 'ORD-9']) {
    assert.ok(first.message.includes(needle), `home briefing missing: ${needle}`);
  }
  assert.ok(homeRequests.some((r) => decodeURIComponent(r.endpoint) === '/api/threads/压缩和换窗?paged=1'));
});

test('collect proceeds and logs when the side never finishes its turn', async (t) => {
  const { sides, manager, rosterStore, sent, logs } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  assert.equal(first.status, 201);
  const stopped = [];
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 1_000 }, compactions: 0 }),
    stop: () => stopped.push(first.id),
  });
  manager.sendBackgroundMessage = (id, message, opts) => {
    if (message.includes('这个副窗要被收起来了')) return new Promise(() => {});   // never resolves
    sent.push({ id, message, opts });
    return Promise.resolve({ text: '' });
  };
  await sides.collect(first.id);
  const raw = rosterStore.roster.find((a) => a.id === first.id);
  assert.equal(raw.side.collected, true);
  assert.deepEqual(stopped, [first.id]);
  assert.ok(logs.some((l) => l.includes('照收')), 'the timeout path is logged');
});

test('concurrent resumes cannot both pass the awake limit', async (t) => {
  const { sides, manager, rosterStore } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w', sideLimit: 1 }],
  });
  const a = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'ba' });
  const rawA = rosterStore.roster.find((x) => x.id === a.id);
  rawA.side.collected = true;
  const b = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'n', branch: 'bb' });
  const rawB = rosterStore.roster.find((x) => x.id === b.id);
  rawB.side.collected = true;
  manager._setRuntime(a.id, { state: 'idle', proc: {}, status: () => ({ context: {} }) });
  manager._setRuntime(b.id, { state: 'idle', proc: {}, status: () => ({ context: {} }) });
  const [r1, r2] = await Promise.all([sides.resume({ id: a.id }), sides.resume({ id: b.id })]);
  const okCount = [r1, r2].filter((r) => r.resumed).length;
  assert.equal(okCount, 1, `two racing resumes must not both fit the limit: ${JSON.stringify([r1, r2])}`);
  const awake = rosterStore.roster.filter((x) => x.side && x.side.collected !== true);
  assert.equal(awake.length, 1);
});

test('a raw parent with no transport opens a local side', async (t) => {
  const { sides, manager } = rig(t, {
    roster: [{ ...PARENT, transport: undefined }],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  assert.equal(opened.status, 201, `raw roster without transport is a local window: ${opened.error}`);
  assert.equal(manager.get(opened.id).transport, 'local');
});

test('a resume in flight holds its slot against open, per workspace only', async (t) => {
  const { sides, manager, rosterStore, homeRequests } = rig(t, {
    roster: [PARENT],
    workspaces: [
      { id: 'ws', displayName: 'W', workDir: '/tmp/w', sideLimit: 1 },
      { id: 'ws2', displayName: 'W2', workDir: '/tmp/w2', sideLimit: 1 },
    ],
    home: () => ({}),
  });
  const a = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'ba' });
  rosterStore.roster.find((x) => x.id === a.id).side.collected = true;
  manager._setRuntime(a.id, { state: 'idle', proc: {}, status: () => ({ context: {} }) });

  // Resume parks on its briefing read; open must see the reservation.
  const resumePromise = sides.resume({ id: a.id });
  await new Promise((resolve) => setImmediate(resolve));
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'n', branch: 'bb' });
  assert.equal(opened.status, 409, `open must count the resuming reservation: ${JSON.stringify(opened)}`);
  assert.equal(opened.code, 'side_limit');
  await resumePromise;

  // A resume in workspace A does not eat workspace B's seat — run them
  // concurrently (each ws is capped at 1, so a cross-workspace reservation
  // makes exactly one fail).
  const parent2 = { ...PARENT, id: 'main-2', displayName: '阿福二', workspace: 'ws2',
    homeIdentity: { id: 'tester2', aliases: ['阿福二'] } };
  rosterStore.commitRoster([...rosterStore.roster, parent2], rosterStore.workspaces, () => {});
  const b = await sides.open({ workspaceId: 'ws2', parentId: 'main-2', parentThread: 'm', branch: 'c1' });
  rosterStore.roster.find((x) => x.id === b.id).side.collected = true;
  // ws's seat is full while `a` is awake — put it back to collected so `d`
  // can open under limit 1.
  rosterStore.roster.find((x) => x.id === a.id).side.collected = true;
  const d = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'o', branch: 'd1' });
  assert.equal(d.status, 201, `second ws side opens once a is collected: ${JSON.stringify(d)}`);
  rosterStore.roster.find((x) => x.id === d.id).side.collected = true;
  manager._setRuntime(b.id, { state: 'idle', proc: {}, status: () => ({ context: {} }) });
  manager._setRuntime(d.id, { state: 'idle', proc: {}, status: () => ({ context: {} }) });
  const [rb, rd] = await Promise.all([sides.resume({ id: b.id }), sides.resume({ id: d.id })]);
  assert.equal([rb, rd].filter((r) => r.resumed).length, 2,
    `a resume racing in ws2 must not be blocked by ws's: ${JSON.stringify([rb, rd])}`);
});

test('fresh resume reads the handoff written this collect, not an older file', async (t) => {
  const { sides, manager, rosterStore, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  const dir = path.join('/tmp/w', '.mousecrew', 'handoff', opened.id);
  fs.mkdirSync(dir, { recursive: true });
  // An older handoff whose name sorts AFTER a dated file ('handoff.md' > '2026-…').
  const oldFile = path.join(dir, 'handoff.md');
  fs.writeFileSync(oldFile, 'OLD_SENTINEL');
  fs.utimesSync(oldFile, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  manager._setRuntime(opened.id, {
    state: 'idle', proc: {}, status: () => ({ context: { tokens: 80_000 } }),
    stop: () => {},
    beginSessionChange: () => 'tok', endSessionChange: () => {},
    newSession: () => ({ previous: null }),
  });
  const origSend = manager.sendBackgroundMessage;
  manager.sendBackgroundMessage = (id, message, opts) => {
    if (id === opened.id && message.includes('这个副窗要被收起来了')) {
      const written = path.join(dir, `${new Date().toISOString().replaceAll(':', '-')}.md`);
      fs.writeFileSync(written, 'NEW_SENTINEL');
      stampAfterCollect(written);
      return Promise.resolve({ text: '' });
    }
    return origSend(id, message, opts);
  };
  await sides.collect(opened.id);
  manager.sendBackgroundMessage = origSend;
  assert.equal(rosterStore.roster.find((a) => a.id === opened.id).side.resume, 'fresh');
  await sides.resume({ id: opened.id });
  assert.ok(sent.at(-1).message.includes('NEW_SENTINEL'), 'resume must read the file written at collect');
  assert.ok(!sent.at(-1).message.includes('OLD_SENTINEL'), 'the older file must not outrank the new one');
});

test('collect invokes onCollect with the side id and its workspace (the production wiring)', async (t) => {
  const calls = [];
  const { sides, manager } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
    onCollect: (id, workspace) => calls.push({ id, workspace }),
  });
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b1' });
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 10_000 }, compactions: 0 }),
    stop: () => {},
  });
  await sides.collect(first.id);
  assert.deepEqual(calls, [{ id: first.id, workspace: 'ws' }],
    "the queue layer must hear which workspace freed a seat — a different workspace queue stays parked");
});

test('collect passes the parent thread name and this mouse\'s orders into the collect message', async (t) => {
  const { sides, manager, rosterStore, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w',
      homeIdentity: { id: 'tester', aliases: ['阿福'] } }],
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '压缩和换窗', branch: '阿福 · 压缩和换窗' });
  manager._setRuntime(opened.id, {
    status: () => ({ context: { tokens: 10_000 } }), stop: () => {},
  });
  const calls = [];
  const orig = sides.threads.threadOrders;
  sides.threads.threadOrders = async (thread) => {
    calls.push(thread);
    return [
      { id: 'ORD-mine-id', status: 'in_progress', title: '按工作区 id', assignee: 'ws' },
      { id: 'ORD-mine-name', status: 'pending_restart', title: '按家里名', assignee: 'tester' },
      { id: 'ORD-mine-alias', status: 'closed', title: '按别名', assignee: '阿福' },
      { id: 'ORD-mine-window', status: 'in_progress', title: '按副窗 id', assignee: opened.id },
      { id: 'ORD-other', status: 'closed', title: '别人的', assignee: 'other-mouse' },
    ];
  };
  await sides.collect(opened.id);
  sides.threads.threadOrders = orig;
  assert.deepEqual(calls, ['压缩和换窗', '压缩和换窗'],
    'collect reads orders on cfg.side.parentThread, once for the note and once again after it');
  const collectMsg = sent.find((m) => m.id === opened.id && m.message.includes('这个副窗要被收起来了'));
  assert.ok(collectMsg.message.includes('这个副窗要被收起来了（单合了，或者闲满一小时）'));
  assert.ok(!collectMsg.message.includes('你闲满一小时'));
  assert.ok(collectMsg.message.includes('thread_log'));
  assert.ok(collectMsg.message.includes('这条主线「压缩和换窗」上派给你的单'));
  for (const needle of ['ORD-mine-id', 'ORD-mine-name', 'ORD-mine-alias', 'ORD-mine-window']) {
    assert.ok(collectMsg.message.includes(needle), `the mouse is matched through every unique workspace identity: ${needle}`);
  }
  assert.ok(!collectMsg.message.includes('ORD-other'), 'orders assigned to someone else stay out');
  assert.equal(rosterStore.roster.find((a) => a.id === opened.id).side.collected, true);
});

test('collect proceeds when the order read fails, and the message says to look itself', async (t) => {
  const { sides, manager, rosterStore, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  manager._setRuntime(opened.id, {
    status: () => ({ context: { tokens: 10_000 } }), stop: () => {},
  });
  const orig = sides.threads.threadOrders;
  sides.threads.threadOrders = () => Promise.reject(new Error('orders down'));
  await sides.collect(opened.id);
  sides.threads.threadOrders = orig;
  const collectMsg = sent.find((m) => m.id === opened.id && m.message.includes('这个副窗要被收起来了'));
  assert.ok(collectMsg.message.includes('这条主线上的单这会儿读不到'), 'a failed read is named, not swallowed');
  assert.ok(collectMsg.message.includes('记一行「下一步」'));
  assert.equal(rosterStore.roster.find((a) => a.id === opened.id).side.collected, true, 'the collect still lands');
});

test('a collect already waiting for the side response does not send a second collect message', async (t) => {
  const { sides, manager, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm', branch: 'b' });
  manager._setRuntime(opened.id, {
    status: () => ({ context: { tokens: 10_000 } }), stop: () => {},
  });
  let release;
  let entered;
  const waiting = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  manager.sendBackgroundMessage = async (id, message, opts) => {
    sent.push({ id, message, opts });
    entered();
    await waiting;
    return { text: '' };
  };
  const first = sides.collect(opened.id);
  await started;
  await sides.collect(opened.id);
  assert.equal(sent.filter((entry) => entry.id === opened.id && entry.message.includes('这个副窗要被收起来了')).length, 1);
  release();
  await first;
});

test('a generic side without parent still collects and resumes in its workspace', async (t) => {
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/w' }];
  const raw = {
    id: 'side-alone', displayName: '阿福 · 压缩和换窗', workspace: 'ws', transport: 'local',
    runner: 'pi', permissions: 'ask', localMcp: true, kimiCu: true,
    pi: { provider: 'p', model: 'm', sessionDir: '/tmp/w/.mousecrew/sessions/side-alone' },
    side: { branch: '阿福 · 压缩和换窗', parentThread: '压缩和换窗', collected: false, resume: 'session' },
  };
  const r = rig(t, { roster: [raw], workspaces });
  r.manager.add(normalizeAgent(raw, workspaces));
  r.manager._setRuntime(raw.id, { stop() {}, status: () => ({ context: { tokens: 0 } }) });
  await r.sides.collect(raw.id);
  assert.equal(r.rosterStore.roster[0].side.collected, true);
  const resumed = await r.sides.resume({ id: raw.id });
  assert.equal(resumed.ok, true);
  assert.equal(r.rosterStore.roster[0].side.collected, false);
  assert.ok(r.sent.some((entry) => entry.id === raw.id));
});

test('workspace limit state uses one default and setLimit persists without collecting awake sides', async (t) => {
  const { sides, manager, rosterStore, agentsFile } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  assert.deepEqual(sides.workspaceStates(), [{ workspace: 'ws', limit: 3, awake: 0, collectedCount: 0 }]);
  assert.equal(sides.setLimit('ws', 2).ok, true);
  const first = await sides.open({ workspaceId: 'ws', parentId: PARENT.id, parentThread: '一', branch: '支一' });
  const second = await sides.open({ workspaceId: 'ws', parentId: PARENT.id, parentThread: '二', branch: '支二' });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.deepEqual(sides.setLimit('ws', 1), { ok: true, status: 200, workspace: 'ws', limit: 1, awake: 2, collectedCount: 0 });
  assert.equal(manager.get(first.id).side.collected, false);
  assert.equal(manager.get(second.id).side.collected, false);
  assert.equal(rosterStore.workspaces[0].sideLimit, 1);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces[0].sideLimit, 1);
});

test('order refs ride the first message of an order-driven open and resume (326)', async (t) => {
  const { sides, manager, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const forOrder = await sides.open({ workspaceId: 'ws', parentId: 'main-window',
    parentThread: '压缩和换窗', branch: '阿福 · 压缩和换窗', orderRefs: ['ORD-1'] });
  assert.equal(forOrder.status, 201);
  assert.deepEqual(sent.at(-1).opts.orderRefs, ['ORD-1'],
    'the opening turn names the session by the order that caused it');

  const manual = await sides.open({ workspaceId: 'ws', parentId: 'main-window',
    parentThread: '另一条线', branch: 'other' });
  assert.deepEqual(sent.at(-1).opts.orderRefs, [],
    'an open with no order still sends a well-formed (empty) ref list — no onStart rename');

  manager._setRuntime(manual.id, {
    status: () => ({ context: { tokens: 5_000 } }),
    stop: () => {}, beginSessionChange: () => 'tok', endSessionChange: () => {},
    newSession: () => ({ previous: null }),
  });
  await sides.collect(manual.id);
  const r = await sides.resume({ id: manual.id, orderRefs: ['ORD-2'] });
  assert.equal(r.mode, 'session');
  assert.deepEqual(sent.at(-1).opts.orderRefs, ['ORD-2'],
    'a resume for an order stamps it on the resumed turn');
});

test('an order-driven open that lands on a collected side forwards the refs to the resumed turn (327)', async (t) => {
  const { sides, manager, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const first = await sides.open({ workspaceId: 'ws', parentId: 'main-window',
    parentThread: '压缩和换窗', branch: '阿福 · 压缩和换窗' });
  assert.equal(first.status, 201);
  manager._setRuntime(first.id, {
    status: () => ({ context: { tokens: 5_000 } }),
    stop: () => {}, beginSessionChange: () => 'tok', endSessionChange: () => {},
    newSession: () => ({ previous: null }),
  });
  await sides.collect(first.id);

  // 这条线已有收起的副窗：open(orderRefs) 转去接回，refs 要落到接回轮的第一句上
  sent.length = 0;
  const reopened = await sides.open({ workspaceId: 'ws', parentId: 'main-window',
    parentThread: '压缩和换窗', branch: '阿福 · 压缩和换窗', orderRefs: ['ORD-3'] });
  assert.equal(reopened.resumed, true, 'the collected side is resumed, not reopened');
  assert.deepEqual(sent.at(-1).opts.orderRefs, ['ORD-3'],
    'the resumed turn names the session by the order that caused it');
});

function pauseResumeRead(sides, t) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const original = sides.threads.getThread;
  const read = t.mock.method(sides.threads, 'getThread', async (...args) => {
    await gate;
    return original(...args);
  });
  return () => { read.mock.restore(); release(); };
}

test('same-side resumes wait for one commit and use one seat; recollect starts a new resume', async t => {
  const { sides, manager, rosterStore, agentsFile, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w', sideLimit: 1 }],
  });
  const a = await sides.open({ workspaceId: 'ws', parentId: PARENT.id, parentThread: 'a', branch: 'ba' });
  manager._setRuntime(a.id, { status: () => ({ context: {} }), stop() {} });
  await sides.collect(a.id);
  const b = await sides.open({ workspaceId: 'ws', parentId: PARENT.id, parentThread: 'b', branch: 'bb' });
  manager._setRuntime(b.id, { status: () => ({ context: {} }), stop() {} });
  await sides.collect(b.id);
  sent.length = 0;
  const release = pauseResumeRead(sides, t);
  const first = sides.resume({ id: a.id });
  let finished = false;
  const second = sides.resume({ id: a.id }).then(result => {
    finished = true;
    assert.equal(manager.get(a.id).side.collected, false, 'awake when the waiter gets ok');
    assert.equal(rosterOf(agentsFile).find(row => row.id === a.id).side.collected, false);
    return result;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false, 'the waiter cannot report ok before the roster commit');
  assert.equal(sides.workspaceState('ws').awake, 1);
  assert.equal((await sides.resume({ id: b.id })).code, 'side_limit');
  release();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.resumed, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.resuming, true);
  assert.equal(sent.filter(row => row.id === a.id).length, 1);
  assert.equal(rosterStore.roster.filter(row => row.side && !row.side.collected).length, 1);
  assert.equal((await sides.resume({ id: a.id })).existing, true);
  await sides.collect(a.id);
  sent.length = 0;
  const again = await sides.resume({ id: a.id });
  assert.equal(again.resumed, true);
  assert.equal(again.resuming, undefined, 'a finished attempt is not cached');
  assert.equal(sent.length, 1);
});

test('same-side resume waiters receive the same limit failure, then a fresh attempt can succeed', async t => {
  const { sides, manager } = rig(t, {
    roster: [PARENT], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w', sideLimit: 1 }],
  });
  const a = await sides.open({ workspaceId: 'ws', parentId: PARENT.id, parentThread: 'a', branch: 'ba' });
  manager._setRuntime(a.id, { status: () => ({ context: {} }), stop() {} });
  await sides.collect(a.id);
  const b = await sides.open({ workspaceId: 'ws', parentId: PARENT.id, parentThread: 'b', branch: 'bb' });
  const [first, second] = await Promise.all([sides.resume({ id: a.id }), sides.resume({ id: a.id })]);
  assert.deepEqual(second, first);
  assert.equal(second.ok, false);
  assert.equal(second.code, 'side_limit');
  manager._setRuntime(b.id, { status: () => ({ context: {} }), stop() {} });
  await sides.collect(b.id);
  assert.equal((await sides.resume({ id: a.id })).resumed, true);
});

test('same-side resume waiters share a thrown commit error and the next attempt does not reuse it', async t => {
  const { sides, manager, rosterStore, agentsFile } = rig(t, {
    roster: [PARENT], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const a = await sides.open({ workspaceId: 'ws', parentId: PARENT.id, parentThread: 'a', branch: 'ba' });
  manager._setRuntime(a.id, { status: () => ({ context: {} }), stop() {} });
  await sides.collect(a.id);
  const error = new Error('fixture roster write failed');
  const commit = t.mock.method(rosterStore, 'commitRoster', () => { throw error; });
  const results = await Promise.allSettled([sides.resume({ id: a.id }), sides.resume({ id: a.id })]);
  assert.deepEqual(results.map(row => row.status), ['rejected', 'rejected']);
  assert.ok(results.every(row => row.reason === error));
  assert.equal(manager.get(a.id).side.collected, true);
  assert.equal(rosterOf(agentsFile).find(row => row.id === a.id).side.collected, true);
  assert.equal(sides.workspaceState('ws').awake, 0);
  commit.mock.restore();
  assert.equal((await sides.resume({ id: a.id })).resumed, true);
});

test('both resume callers are refused while the same side is being collected', async t => {
  const { sides, manager } = rig(t, {
    roster: [PARENT], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const a = await sides.open({ workspaceId: 'ws', parentId: PARENT.id, parentThread: 'a', branch: 'ba' });
  manager._setRuntime(a.id, { status: () => ({ context: {} }), stop() {} });
  const collecting = sides.collect(a.id);
  const results = await Promise.all([sides.resume({ id: a.id }), sides.resume({ id: a.id })]);
  assert.ok(results.every(result => result.ok === false && result.status === 409
    && result.code === 'collect_in_flight'));
  await collecting;
  assert.equal((await sides.resume({ id: a.id })).resumed, true);
});

// Manual collect over the real HTTP route on a real createSideWindows: the reply
// says what happened. One open side, idle, with a stoppable runtime.
async function collectRoute(t, rigOptions = {}) {
  const h = rig(t, { roster: [PARENT], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }], ...rigOptions });
  const opened = await h.sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: '主线', branch: '收窗回话' });
  const stopped = [];
  h.manager._setRuntime(opened.id, {
    status: () => ({ context: { tokens: 1_000 }, compactions: 0 }),
    stop() { stopped.push(opened.id); this.state = 'stopped'; this.proc = null; },
  });
  const app = express();
  app.use(express.json());
  app.use(createSideWindowsRouter({ sides: h.sides }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = async (id) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/side-windows/${encodeURIComponent(id)}/collect`,
      { method: 'POST' });
    return { status: response.status, body: await response.json() };
  };
  const collected = () => h.rosterStore.roster.find((agent) => agent.id === opened.id).side.collected === true;
  return { ...h, opened, stopped, post, collected };
}

test('manual collect route: an idle side is collected and the reply is 200 { ok: true }', async (t) => {
  const r = await collectRoute(t);
  assert.deepEqual(await r.post(r.opened.id), { status: 200, body: { ok: true } });
  assert.equal(r.collected(), true);
  assert.deepEqual(r.stopped, [r.opened.id]);
});

test('manual collect route: a side already collected answers 200 { ok: true, already: true } and does no work', async (t) => {
  const r = await collectRoute(t);
  await r.sides.collect(r.opened.id);
  const notes = r.sent.length;
  assert.deepEqual(await r.post(r.opened.id), { status: 200, body: { ok: true, already: true } });
  assert.equal(r.sent.length, notes, 'no second collect note');
  assert.deepEqual(r.stopped, [r.opened.id], 'stopped once, by the first collect');
});

test('manual collect route: an id it cannot recognise, a main window included, is 404 unknown_side_window', async (t) => {
  const r = await collectRoute(t);
  for (const id of ['no-such-window', 'main-window']) {
    const reply = await r.post(id);
    assert.equal(reply.status, 404, id);
    assert.equal(reply.body.code, 'unknown_side_window', id);
    assert.match(reply.body.error, /认不出/);
  }
  assert.equal(r.collected(), false, 'the open side is untouched');
});

test('manual collect route: a collect already running answers 409 collect_in_flight, then the first one lands', async (t) => {
  const r = await collectRoute(t, { collectTimeoutMs: 10_000 });
  let release;
  r.manager.sendBackgroundMessage = (id, message, opts) => {
    r.sent.push({ id, message, opts });
    return new Promise((resolve) => { release = resolve; });
  };
  const notes = r.sent.length;
  const first = r.sides.collect(r.opened.id);
  for (let i = 0; i < 50 && !release; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(release, 'the first collect is holding on its note');
  const reply = await r.post(r.opened.id);
  assert.equal(reply.status, 409);
  assert.equal(reply.body.code, 'collect_in_flight');
  assert.match(reply.body.error, /正在收/);
  release({ text: '' });
  assert.deepEqual(await first, { ok: true });
  assert.equal(r.collected(), true);
  assert.equal(r.sent.length, notes + 1, 'one collect note: the second call never sent its own');
});

test('manual collect route: a side that is not idle is 409 collect_deferred, stays up, and its idle hour starts over', async (t) => {
  const r = await collectRoute(t);
  Object.assign(r.manager.runtime(r.opened.id), { state: 'busy', currentJob: { text: 'still working' } });
  const before = r.fired.length;
  const reply = await r.post(r.opened.id);
  assert.equal(reply.status, 409);
  assert.equal(reply.body.code, 'collect_deferred');
  assert.match(reply.body.error, /窗口不空闲.*这回没收.*重新计时/);
  assert.equal(r.collected(), false);
  assert.deepEqual(r.stopped, []);
  assert.equal(r.fired.length, before + 1, 'the idle hour is armed again');
  assert.equal(r.fired.filter((handle) => !handle.cleared).length, 1, 'exactly one hour left running');
});

// A handoff prewrite still in flight on the real prewrite base class: the fork
// is a stub process and the stall / deadline timers only fire by hand. Wired to
// the manager the way AgentManager wires it, with the real WashFailure listening.
function inFlightPrewrite(t, manager, id) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'side-prewrite-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const timers = [];
  const killed = [];
  class StubPrewrite extends HandoffPrewrite {
    privateRoot() { return root; }
    prepare() {
      const proc = { exitCode: null, signalCode: null,
        kill(signal) { killed.push(signal); proc.signalCode = signal; return true; } };
      return { proc };
    }
    run() {}
  }
  const failures = [];
  manager.on('handoff-prewrite:failure', (event) => failures.push(event));
  const prewrite = new StubPrewrite(manager.get(id), {
    stallMs: 600_000, timeoutMs: 1_800_000,
    setTimeout: (fn, ms) => { const handle = { fn, ms, cleared: false }; timers.push(handle); return handle; },
    clearTimeout: (handle) => { if (handle) handle.cleared = true; },
    onFailure: (failure) => manager.emit('handoff-prewrite:failure', { agent: id, ...failure }),
  });
  assert.equal(prewrite.start({ status: () => ({ sessionId: 'side-session' }) }), true);
  manager._prewrites.set(id, prewrite);
  return {
    prewrite, failures, killed,
    passDeadlines() { for (const handle of timers.filter((item) => !item.cleared)) handle.fn(); },
  };
}

function washFailureRig(manager) {
  const marked = [];
  manager.scheduleAutoWash = () => {};
  new WashFailure({ manager, mainAgent: { resolve: () => ({
    window: 'main-window', workspace: 'ws', agent: manager.get('main-window') }) } });
  const runtime = (tokens) => ({
    status: () => ({ sessionId: 'side-session', state: 'idle', context: { tokens }, compactions: 0 }),
    stop: () => {},
    markWashFailure: (incident) => { marked.push(incident); return true; },
    armWashStop: () => true,
  });
  return { marked, runtime };
}

const alarmsToMain = (sent) => sent.filter((m) => m.id === 'main-window' && m.message.includes('后台分叉写交接没成'));

test('collecting a side discards its prewrite still in flight; past the stall it reports nothing, fresh or session', async (t) => {
  const { sides, manager, rosterStore, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const wash = washFailureRig(manager);

  const below = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm1', branch: 'b1' });
  manager._setRuntime(below.id, wash.runtime(10_000));
  const session = inFlightPrewrite(t, manager, below.id);
  await sides.collect(below.id);
  assert.equal(rosterStore.roster.find((a) => a.id === below.id).side.resume, 'session');
  session.passDeadlines();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(session.failures, [], 'no prewrite failure once the stall and deadline pass');
  assert.equal(session.prewrite.record, null, 'the fork record is gone at collect');
  assert.deepEqual(session.killed, ['SIGTERM'], 'the fork process is stopped at collect');

  const past = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm2', branch: 'b2' });
  manager._setRuntime(past.id, wash.runtime(80_000));
  const fresh = inFlightPrewrite(t, manager, past.id);
  const origSend = manager.sendBackgroundMessage;
  manager.sendBackgroundMessage = (id, message, opts) => {
    if (id === past.id && message.includes('这个副窗要被收起来了')) {
      const dir = path.join('/tmp/w', '.mousecrew', 'handoff', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'handoff.md'), 'COLLECT_PREWRITE handoff');
      stampAfterCollect(path.join(dir, 'handoff.md'));
      return Promise.resolve({ text: '' });
    }
    return origSend(id, message, opts);
  };
  await sides.collect(past.id);
  manager.sendBackgroundMessage = origSend;
  assert.equal(rosterStore.roster.find((a) => a.id === past.id).side.resume, 'fresh');
  fresh.passDeadlines();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fresh.failures, [], 'no prewrite failure once the stall and deadline pass');
  assert.equal(fresh.prewrite.record, null);
  assert.deepEqual(fresh.killed, ['SIGTERM']);

  assert.deepEqual(wash.marked, [], 'no wash-failure lock on either collected side');
  assert.deepEqual(alarmsToMain(sent), [], 'the main window gets no wash-failure alarm');
});

test('a side that stays awake keeps its prewrite: the stall still reports, locks and alarms', async (t) => {
  const { sides, manager, rosterStore, sent } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const wash = washFailureRig(manager);
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm1', branch: 'b1' });
  manager._setRuntime(opened.id, wash.runtime(10_000));
  const awake = inFlightPrewrite(t, manager, opened.id);
  const origSend = manager.sendBackgroundMessage;
  manager.sendBackgroundMessage = (id, message, opts) => {
    if (id === opened.id && message.includes('这个副窗要被收起来了')) manager.runtime(id).state = 'busy';
    return origSend(id, message, opts);
  };
  await sides.collect(opened.id);
  manager.sendBackgroundMessage = origSend;
  assert.notEqual(rosterStore.roster.find((a) => a.id === opened.id).side.collected, true, 'the side stays awake');
  assert.ok(awake.prewrite.record, 'the prewrite is still in flight');
  assert.deepEqual(awake.killed, []);

  awake.passDeadlines();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(awake.failures.map((f) => [f.agent, f.reason]), [[opened.id, 'prewrite_stalled']]);
  assert.deepEqual(wash.marked.map((incident) => incident.reason), ['prewrite_stalled']);
  assert.equal(alarmsToMain(sent).length, 1);
});

test('a prewrite discard that throws is logged and the side is still collected', async (t) => {
  const { sides, manager, rosterStore, logs } = rig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  const opened = await sides.open({ workspaceId: 'ws', parentId: 'main-window', parentThread: 'm1', branch: 'b1' });
  const stopped = [];
  manager._setRuntime(opened.id, {
    status: () => ({ context: { tokens: 10_000 }, compactions: 0 }),
    stop: () => stopped.push(opened.id),
  });
  manager.discardHandoffPrewrite = () => { throw new Error('fixture discard failed'); };
  await sides.collect(opened.id);
  assert.deepEqual(stopped, [opened.id]);
  assert.equal(rosterStore.roster.find((a) => a.id === opened.id).side.collected, true);
  assert.ok(logs.some((l) => l.includes('作废交接预写失败（fixture discard failed），照收')));
});
