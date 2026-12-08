'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWindowOpening } = require('../src/lib/window-opening');

const raceMain = {
  id: 'main-window', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'pi',
  permissions: 'ask', workDir: '/tmp/ws',
  pi: { provider: 'fixture', model: 'fixture', sessionDir: '/tmp/ws/main-window' },
};

function rig({ roster = [], workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws' }] } = {}) {
  const rows = roster.map(row => structuredClone(row));
  const registry = new Map(rows.map(row => [row.id, row]));
  const threadRows = new Map();
  const sent = [];
  const opened = [];
  const manager = {
    get: id => registry.get(id) || null,
    list: () => [...registry.values()],
    add(entry) { registry.set(entry.id, entry); return true; },
    rename(id, entry) { registry.set(id, entry); return true; },
    sendBackgroundMessage(id, text, options) {
      sent.push({ id, text, options });
      return Promise.resolve();
    },
  };
  const rosterStore = {
    roster: rows, workspaces,
    commitRoster(next, _spaces, update) {
      update(next);
      rows.splice(0, rows.length, ...next);
    },
  };
  const threads = {
    async getThread(name) { return threadRows.get(name) || null; },
    async branchFor(mouse, parent) {
      return [...threadRows.values()].find(row => row.kind === 'branch'
        && row.parent === parent && row.owner === mouse.workspace) || null;
    },
    async openBranch(mouse, parent, project) {
      const name = `${mouse.displayName} · ${parent}`;
      threadRows.set(name, { name, owner: mouse.workspace, project, kind: 'branch', parent });
      return name;
    },
    async openMain(mouse, name, project) {
      const row = { name, owner: mouse.workspace, project, kind: 'main' };
      threadRows.set(name, row);
      return row;
    },
    async mainRows() { return [...threadRows.values()].filter(row => row.kind === 'main'); },
    async ownerRows(owner) { return [...threadRows.values()].filter(row => row.owner === owner).slice(0, 200); },
    async namedRows(names) { return [...threadRows.values()].filter(row => names.includes(row.name)); },
  };
  const sides = {
    threads,
    async open({ entry }) {
      opened.push(entry);
      rows.push(entry);
      registry.set(entry.id, entry);
      return { ok: true, status: 201, id: entry.id, displayName: entry.displayName };
    },
    async resume({ id }) { return { ok: true, status: 200, id, resumed: true }; },
  };
  const opening = createWindowOpening({ manager, rosterStore, sides, validateConfig: () => null });
  opening.setQueue({ has: () => null, place: entry => opening.openSide(entry, []) });
  return { opening, threadRows, threads, sent, opened };
}

test('board preparation gives the main agent the workspace while preserving the workspace-main text', async () => {
  const { opening, threadRows } = rig({ workspaces: [
    { id: 'front', displayName: '前台', workDir: '/tmp/front' },
    { id: 'back', displayName: '后厨', workDir: '/tmp/back' },
  ] });
  threadRows.set('同名线', { name: '同名线', kind: 'main' });
  const front = await opening.prepareForward({ workspaceId: 'front', thread: '同名线' });
  const back = await opening.prepareForward({ workspaceId: 'back', thread: '同名线' });
  assert.equal(front.text, back.text);
  assert.ok(!front.text.includes('前台'));
  assert.ok(!back.text.includes('后厨'));
  assert.match(front.mainAgentText, /工作区「前台」.*「同名线」/);
  assert.match(back.mainAgentText, /工作区「后厨」.*「同名线」/);
});

test('board forward delivers only the thread name to the workspace main window', async () => {
  const { opening, threadRows, sent } = rig({ roster: [{ id: 'main-1', workspace: 'ws', displayName: '阿福' }] });
  threadRows.set('灵感线', {
    name: '灵感线', kind: 'main', status: 'discussing', goal: '不能进话里', next: '也不能',
    log: [{ what: '日志也不能进话里' }],
  });
  const result = await opening.forwardToMain({ workspaceId: 'ws', thread: '灵感线' });
  assert.deepEqual(result, { ok: true, status: 200, target: 'main', workspace: 'ws', window: 'main-1', thread: '灵感线' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 'main-1');
  assert.equal(sent[0].text, '【App 递来的话】她在看板上把这条线转给你：「灵感线」。这事已经对应了一条线程——用 thread_show 读它的目标、下一步和日志，接着聊。');
  for (const leaked of ['不能进话里', '也不能', '日志也不能进话里']) {
    assert.ok(!sent[0].text.includes(leaked), `log/goal leaked: ${leaked}`);
  }
  assert.deepEqual(sent[0].options, { showReply: true, caller: 'board' });
});

test('board forward refuses a missing or archived thread without delivering', async () => {
  const { opening, threadRows, sent } = rig({ roster: [{ id: 'main-1', workspace: 'ws' }] });
  const missing = await opening.forwardToMain({ workspaceId: 'ws', thread: '没了' });
  assert.deepEqual(missing, { ok: false, status: 404, error: '这条线不在了', code: 'thread_not_found' });
  threadRows.set('旧线', { name: '旧线', kind: 'main', archived_at: '2026-10-01' });
  const archivedResult = await opening.forwardToMain({ workspaceId: 'ws', thread: '旧线' });
  assert.equal(archivedResult.ok, false);
  assert.equal(archivedResult.status, 404);
  assert.equal(archivedResult.code, 'thread_not_found');
  threadRows.set('坏线', { name: '坏线', error: 'store exploded' });
  const broken = await opening.forwardToMain({ workspaceId: 'ws', thread: '坏线' });
  assert.equal(broken.ok, false);
  assert.equal(broken.status, 409);
  assert.equal(broken.error, 'store exploded');
  assert.equal(sent.length, 0);
});

test('board thread reads speak human words for home errors: 404 is gone, the rest is unreadable', async () => {
  const { opening, threads, sent } = rig({ roster: [{ id: 'main-1', workspace: 'ws' }] });
  // 自用版服务器的 404 经 HomeConnection 抛成 { code: 'http_404' }（没有 status）——线不在，照实说。
  threads.getThread = async () => { throw Object.assign(new Error('http_404'), { code: 'http_404', statusCode: 404 }); };
  assert.deepEqual(await opening.forwardToMain({ workspaceId: 'ws', thread: '没了' }),
    { ok: false, status: 404, error: '这条线不在了', code: 'thread_not_found' });
  assert.deepEqual(await opening.openBoardSide({ workspaceId: 'ws', thread: '没了' }),
    { ok: false, status: 404, error: '这条线不在了', code: 'thread_not_found' });
  // 超时、断网这类读不到的：说人话，⛔ 把内部错误串糊上去。
  threads.getThread = async () => { throw Object.assign(new Error('timeout'), { code: 'timeout' }); };
  for (const unreadable of [
    await opening.forwardToMain({ workspaceId: 'ws', thread: '卡住的线' }),
    await opening.openBoardSide({ workspaceId: 'ws', thread: '卡住的线' }),
  ]) {
    assert.equal(unreadable.ok, false);
    assert.equal(unreadable.status, 502);
    assert.equal(unreadable.code, 'thread_unreadable');
    assert.equal(unreadable.error, '这条线读不到，稍后再试');
    assert.ok(!unreadable.error.includes('timeout'), '内部错误串不许糊给她');
  }
  assert.equal(sent.length, 0);
});

test('board forward never falls back to a side or latest window when no main exists', async () => {
  const { opening, threadRows, sent } = rig({
    roster: [{ id: 'side-1', workspace: 'ws', displayName: '阿福 · 灵感线',
      side: { parent: 'x', branch: 'b', parentThread: '灵感线', collected: false, resume: 'session' } }],
  });
  threadRows.set('灵感线', { name: '灵感线', kind: 'main' });
  const result = await opening.forwardToMain({ workspaceId: 'ws', thread: '灵感线' });
  assert.deepEqual(result, { ok: false, status: 409, error: '这个工作区没有主窗', code: 'no_main_window' });
  assert.equal(sent.length, 0);
});

test('board forward reports unknown workspace and non-local main honestly', async () => {
  const { opening, threadRows, sent } = rig({ roster: [{ id: 'main-1', workspace: 'ws', transport: 'remote' }] });
  threadRows.set('灵感线', { name: '灵感线', kind: 'main' });
  const unknown = await opening.forwardToMain({ workspaceId: 'nowhere', thread: '灵感线' });
  assert.deepEqual(unknown, { ok: false, status: 404, error: 'unknown workspace' });
  const remote = await opening.forwardToMain({ workspaceId: 'ws', thread: '灵感线' });
  assert.deepEqual(remote, { ok: false, status: 409, error: '这个工作区的主窗不在本机，递不到', code: 'main_not_local' });
  assert.equal(sent.length, 0);
});

test('board side opening relays the one open path but refuses dead threads first', async () => {
  const { opening, threadRows, opened } = rig({ roster: [structuredClone(raceMain)] });
  threadRows.set('灵感线', { name: '灵感线', kind: 'main', project: 'app' });
  const missing = await opening.openBoardSide({ workspaceId: 'ws', thread: '没了' });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
  assert.equal(missing.code, 'thread_not_found');
  const archivedRow = { name: '旧线', kind: 'main', archived_at: '2026-10-01' };
  threadRows.set('旧线', archivedRow);
  const archivedResult = await opening.openBoardSide({ workspaceId: 'ws', thread: '旧线' });
  assert.equal(archivedResult.status, 404);
  const result = await opening.openBoardSide({ workspaceId: 'ws', thread: '灵感线' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 201);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].side.parentThread, '灵感线');
});

test('board side opening still refuses a branch thread through the shared gate', async () => {
  const { opening, threadRows, opened } = rig({ roster: [structuredClone(raceMain)] });
  threadRows.set('分支线', { name: '分支线', kind: 'branch', parent: '主线', project: 'app' });
  const result = await opening.openBoardSide({ workspaceId: 'ws', thread: '分支线' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(result.code, 'branch_thread');
  assert.equal(opened.length, 0);
});
