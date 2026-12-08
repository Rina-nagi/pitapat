'use strict';

const { threadArchived } = require('./side-threads');

function createBoardThreadActions({ manager, sides, open, workspace, mainWindow }) {
  async function readOpenThread(name) {
    let current = null;
    try { current = await sides.threads.getThread(name); } catch (error) {
      if (error?.code === 'http_404') return { ok: false, status: 404, error: '这条线不在了', code: 'thread_not_found' };
      return { ok: false, status: 502, error: '这条线读不到，稍后再试', code: 'thread_unreadable' };
    }
    if (current && (current.error || current.ok === false)) {
      return { ok: false, status: current.status || 409, error: current.error || 'main thread unavailable', code: current.code || 'thread_unavailable' };
    }
    return !current || threadArchived(current)
      ? { ok: false, status: 404, error: '这条线不在了', code: 'thread_not_found' }
      : { ok: true, thread: current };
  }

  async function openBoardSide({ workspaceId, thread } = {}) {
    const name = typeof thread === 'string' ? thread.trim() : '';
    if (!name) return { ok: false, status: 400, error: 'thread is required' };
    const gate = await readOpenThread(name);
    if (!gate.ok) return gate;
    return open({ workspaceId, topic: name });
  }

  async function prepareForward({ workspaceId, thread } = {}) {
    const space = workspace(workspaceId);
    if (!space) return { ok: false, status: 404, error: 'unknown workspace' };
    const name = typeof thread === 'string' ? thread.trim() : '';
    if (!name) return { ok: false, status: 400, error: 'thread is required' };
    const gate = await readOpenThread(name);
    if (!gate.ok) return gate;
    const main = mainWindow(space.id);
    return {
      ok: true, status: 200, workspace: space.id, thread: name,
      main: main?.id || null,
      localMain: main && (main.transport || 'local') === 'local' ? main.id : null,
      text: `【App 递来的话】她在看板上把这条线转给你：「${name}」。这事已经对应了一条线程——用 thread_show 读它的目标、下一步和日志，接着聊。`,
      mainAgentText: `【App 递来的话】她在看板上把工作区「${space.displayName || space.name || space.id}」的这条线转给你：「${name}」。这事已经对应了一条线程——用 thread_show 读它的目标、下一步和日志，接着聊。`,
    };
  }

  async function forwardToMain(input) {
    const prepared = await prepareForward(input);
    if (!prepared.ok) return prepared;
    const main = prepared.main ? manager.get(prepared.main) : null;
    if (!main) return { ok: false, status: 409, error: '这个工作区没有主窗', code: 'no_main_window' };
    if ((main.transport || 'local') !== 'local') return { ok: false, status: 409, error: '这个工作区的主窗不在本机，递不到', code: 'main_not_local' };
    try {
      void manager.sendBackgroundMessage(main.id, prepared.text, { showReply: true, caller: 'board' }).catch(() => {});
    } catch (error) {
      return { ok: false, status: error.status || 500, error: error.message };
    }
    return { ok: true, status: 200, target: 'main', workspace: prepared.workspace,
      window: main.id, thread: prepared.thread };
  }

  return { openBoardSide, prepareForward, forwardToMain };
}

module.exports = { createBoardThreadActions };
