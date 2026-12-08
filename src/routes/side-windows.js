'use strict';

// routes/side-windows.js — the backend door for opening, collecting, and
// resuming side windows. The rules live in lib/side-window.js; this file only
// shapes HTTP.

const express = require('express');
const { checkedBrain, mainAgentGate, windowBrain } = require('../lib/order-brain');
const { createMainWindowMessage } = require('../lib/main-window-message');
const { reviewNotifications } = require('../lib/order-user-notifications');
const { createOrderNotices } = require('../lib/order-hold');
const { notifyFlowChange } = require('../lib/order-transition-wake');
const { isUserAuth } = require('../lib/order-roles');
const { sideRead } = require('../lib/side-window-page');
const { uncollectedWindows } = require('../lib/uncollected-windows');

function editorOf(req) {
  return isUserAuth(req.mousecrewAuth?.kind) ? 'user' : (req.mousecrewAgent || null);
}

function createSideWindowsRouter({ sides, queue, mainAgent, openings, manager, dispatcher, identity, workspaceBrain, userReports, deliveryFlow, store, phonePush }) {
  // No requireToken here: this router is mounted inside the agents router,
  // which gates every route with the server token already. The sides manager
  // is created once at assembly (routes/agents.js) and shared with the
  // dispatch layer that routes order messages into side windows.
  const router = express.Router();
  const sendMainMessage = createMainWindowMessage({ manager, dispatcher, openings });
  const { wake, sendNotice } = createOrderNotices({ store, identity });

  function mainAgentRoute(handler, { userToo = false } = {}) {
    return async (req, res) => {
      const byUser = userToo && isUserAuth(req.mousecrewAuth?.kind);
      if (!byUser && !mainAgentGate(req, res, { mainAgent, manager })) return undefined;
      try { return await handler(req, res); }
      catch { return res.status(500).json({ error: '主 agent 工具暂时用不了', code: 'main_agent_tool_failed' }); }
    };
  }

  function workspaceId(value) {
    return identity.workTargetOf(value)?.workspaceId || null;
  }

  function failed(res, result) {
    if ((result.status || 500) >= 500) {
      return res.status(result.status || 500).json({
        error: '主 agent 工具暂时用不了', code: 'main_agent_tool_failed',
      });
    }
    return res.status(result.status || 400).json(result);
  }

  async function deliverBoardForward(prepared, window, target) {
    const cfg = manager?.get?.(window);
    if (!cfg) return { ok: false, status: 404, error: '目标窗口不在了', code: 'forward_window_missing' };
    let accept;
    const accepted = new Promise(resolve => { accept = resolve; });
    const text = target === 'main_agent' ? prepared.mainAgentText : prepared.text;
    let pending;
    try {
      pending = dispatcher?.deliverDirect
        ? dispatcher.deliverDirect(window, text, {
          showReply: true, caller: 'board',
          ...(cfg.side?.collected === true ? { onAccepted: ({ id }) => accept({ id }) } : {}),
        })
        : manager.sendBackgroundMessage(window, text, { showReply: true, caller: 'board' });
    } catch (error) {
      return { ok: false, status: error.status || 500, error: error.message };
    }
    if (cfg.side?.collected !== true) {
      void Promise.resolve(pending).catch(() => {});
      return { ok: true, status: 200, target, workspace: prepared.workspace,
        window, thread: prepared.thread };
    }
    const outcome = await Promise.race([
      accepted,
      Promise.resolve(pending).then(result => result?.skipped === 'queued'
        ? { queued: true } : { id: window }, error => ({ error })),
    ]);
    if (outcome.error) return { ok: false, status: outcome.error.status || 500, error: outcome.error.message };
    if (outcome.queued) return { ok: true, status: 202, queued: true, target,
      workspace: prepared.workspace, window, thread: prepared.thread };
    const destination = outcome.id;
    const delivered = manager.get(destination);
    const actualTarget = destination === window ? target
      : delivered?.workspace === prepared.workspace && !delivered.side ? 'main' : 'main_agent';
    return { ok: true, status: 200, target: actualTarget, workspace: prepared.workspace,
      window: destination, thread: prepared.thread };
  }

  function openedWindow(result, { workspace, thread = null, main = false } = {}) {
    const cfg = result.id ? manager.get(result.id) : null;
    const brain = cfg ? windowBrain(cfg) : null;
    return {
      ...result, workspace, ...(thread ? { thread } : {}),
      ...(cfg ? {
        window: cfg.id, state: cfg.side?.collected === true ? 'collected' : 'awake',
        ...brain,
      } : {}),
      hint: result.hint || (main
        ? `主窗 ${cfg?.displayName || result.id} 开好了`
        : result.resuming
          ? `副窗 ${cfg?.displayName || result.id} 正在接回，沿用这只，没有再送第一句话`
          : result.existing
            ? `副窗 ${cfg?.displayName || result.id} 已经醒着，沿用这只，没有再送第一句话`
            : result.resumed
              ? `副窗 ${cfg?.displayName || result.id} 接回了，第一句话已经送进去`
              : `副窗 ${cfg?.displayName || result.id} 开好了，第一句话已经送进去`),
    };
  }

  router.post('/api/side-windows/main-message', (req, res) => {
    if (req.mousecrewAuth?.kind !== 'scoped') return res.status(403).json({ error: '这个工具只给窗口用' });
    const side = manager.get(req.mousecrewAgent);
    if (!side) return res.status(403).json({ error: '调用窗口不在了' });
    if (!side.side) return res.status(400).json({ error: '这个工具只给副窗用；主窗找副窗用单上的留言或线' });
    const result = sendMainMessage(side, req.body);
    return res.status(result.status).json(result);
  });

  router.get('/api/side-windows', (req, res) => {
    const read = sideRead(req.query);
    if (read === null) {
      return res.json({ sides: uncollectedWindows(sides.list()),
        queued: queue.queued(), workspaces: sides.workspaceStates() });
    }
    if (read.error) return res.status(400).json(read.error);
    if (!read.workspace) return res.json({ sides: sides.pick(read) });
    try { return res.json(sides.collectedSides(read.workspace, read)); }
    catch (error) {
      if (error.code === 'invalid_cursor') return res.status(400).json({ code: 'invalid_cursor' });
      throw error;
    }
  });

  router.get('/api/window-open-options', async (_req, res) => {
    try { return res.json({ workspaces: await openings.options() }); }
    catch (error) { return res.status(500).json({ error: error.message }); }
  });

  router.get('/api/main-agent', (_req, res) => {
    res.json(mainAgent.read());
  });

  router.put('/api/main-agent', (req, res) => {
    try {
      if (!Object.hasOwn(req.body || {}, 'workspace')) {
        return res.status(400).json({ error: 'workspace is required' });
      }
      const result = mainAgent.write(req.body.workspace);
      if (!result.ok) return res.status(result.status).json(result);
      const { workspace, window, problem } = result;
      return res.json({ workspace, window, problem });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  router.get('/api/delivery-flow', (req, res) => {
    res.json(deliveryFlow.view(req.query?.project ? String(req.query.project) : null));
  });

  router.put('/api/main-agent/delivery-flow', mainAgentRoute(async (req, res) => {
    const body = req.body || {};
    const result = deliveryFlow.save({
      review: body.review, merge: body.merge, after_merge: body.after_merge,
      project: body.project, clear: body.clear === true,
      setBy: editorOf(req),
    });
    return res.status(result.status || 200).json(result.body || result);
  }));

  router.put('/api/main-agent/orders/:id/flow', mainAgentRoute(async (req, res) => {
    const body = req.body || {};
    const before = store?.order.getById.get(req.params.id);
    const result = deliveryFlow.setOrderFlow({
      id: req.params.id, review: body.review, merge: body.merge, after_merge: body.after_merge,
      actor: editorOf(req),
    });
    if (result.ok && before) {
      notifyFlowChange({ identity, workspace: manager, wake, sendNotice, phonePush }, before, store.order.getById.get(before.id));
    }
    return res.status(result.status || 200).json(result.body || result);
  }, { userToo: true }));

  router.get('/api/user-notifications', (_req, res) => {
    res.json({ notifications: [...(userReports?.list() || []), ...(store ? reviewNotifications(store) : [])] });
  });

  router.post('/api/main-agent/reports/:id/done', mainAgentRoute(async (req, res) => {
    const result = await userReports.complete(req.params.id, req.body?.resolution, req.body?.need_user ?? false);
    return res.status(result.status).json(result);
  }));

  router.get('/api/main-agent/brains', mainAgentRoute(async (_req, res) => {
    const result = await workspaceBrain.list();
    return res.status(result.status).json(result.ok ? { providers: result.providers } : result);
  }, { userToo: true }));

  router.put('/api/main-agent/workspaces/:workspace/brain', mainAgentRoute(async (req, res) => {
    const body = req.body || {};
    if (body.clear === true && Object.hasOwn(body, 'brain')) {
      return res.status(400).json({ error: 'send brain or clear, not both' });
    }
    if (body.clear !== true && !Object.hasOwn(body, 'brain')) {
      return res.status(400).json({ error: 'brain or clear is required' });
    }
    const target = workspaceId(req.params.workspace);
    if (!target) return res.status(404).json({ error: 'unknown or ambiguous workspace' });
    let brain = null;
    if (body.clear !== true) {
      const checked = await checkedBrain(req, res, workspaceBrain);
      if (!checked) return;
      brain = checked.brain;
    }
    const result = workspaceBrain.write(target, brain);
    if (!result.ok) return failed(res, result);
    return res.json({ ...result, hint: brain ? '工作区模型记住了；以后开的窗口会用它' : '工作区模型清掉了' });
  }));

  router.post('/api/main-agent/side-windows', mainAgentRoute(async (req, res) => {
    const body = req.body || {};
    const thread = typeof body.thread === 'string' ? body.thread.trim() : '';
    if (!thread) return res.status(400).json({ error: 'thread is required; use main_window_open for a main window' });
    if (typeof body.workspace !== 'string' || !body.workspace.trim()) {
      return res.status(400).json({ error: 'workspace is required' });
    }
    const target = workspaceId(body.workspace);
    if (!target) return res.status(404).json({ error: 'unknown or ambiguous workspace' });
    const checked = await checkedBrain(req, res, workspaceBrain);
    if (!checked) return;
    const result = await openings.open({
      workspaceId: target, topic: thread, project: body.project, brain: checked.brain,
    });
    if (result.queued) {
      const queued = queue.queued();
      const position = queued.findIndex((item) => item.workspace === target && item.thread === thread) + 1;
      const brainIgnored = Boolean(result.brainIgnored);
      return res.status(202).json({
        ok: true, queued: true, workspace: target, thread, position,
        ...(brainIgnored ? { brainIgnored: true } : {}),
        hint: brainIgnored
          ? `副窗位子满了，排在第 ${position} 个；这条线已经在排，这次带的模型用不上，排到时沿用先排进去那一条的设置（它没带模型就照工作区模型或原来的抄法）；想换模型，等开出来以后再换`
          : `副窗位子满了，排在第 ${position} 个`,
      });
    }
    if (!result.ok) return failed(res, result);
    return res.status(result.status || 200).json(openedWindow(result, { workspace: target, thread }));
  }));

  router.post('/api/main-agent/main-windows', mainAgentRoute(async (req, res) => {
    const body = req.body || {};
    if (typeof body.workspace !== 'string' || !body.workspace.trim()) {
      return res.status(400).json({ error: 'workspace is required' });
    }
    const target = workspaceId(body.workspace);
    if (!target) return res.status(404).json({ error: 'unknown or ambiguous workspace' });
    const checked = await checkedBrain(req, res, workspaceBrain);
    if (!checked) return;
    const result = await openings.openMain({
      workspaceId: target, displayName: body.displayName, brain: checked.brain,
    });
    if (!result.ok) return failed(res, result);
    return res.status(result.status || 201).json(openedWindow(result, { workspace: target, main: true }));
  }));

  router.post('/api/main-agent/side-window', async (req, res) => {
    try {
      const main = mainAgent.resolve({ allowEmpty: openings.generic });
      if (main.problem) return res.status(409).json({
        error: 'main agent unavailable', workspace: main.workspace, window: main.window, problem: main.problem,
      });
      const requestedTopic = req.body?.topic ?? req.body?.thread;
      const threadName = typeof requestedTopic === 'string' ? requestedTopic.trim() : '';
      if (!threadName) return res.status(400).json({ error: 'thread is required' });
      const result = await openings.open({
        workspaceId: main.workspace,
        parentId: main.window,
        topic: threadName,
      });
      if (result.queued) {
        return res.status(202).json({ ok: true, queued: true, parent: main.window, workspace: main.workspace, thread: threadName });
      }
      if (!result.ok) return res.status(result.status).json(result);
      return res.status(result.status || 200).json(result);
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
  });

  // The board's two thread actions. App-only — scoped tokens are
  // refused because these routes are deliberately not in SCOPED_ROUTES.
  router.post('/api/board/thread/side-window', async (req, res) => {
    try {
      const body = req.body || {};
      const workspaceId = typeof body.workspace === 'string' ? body.workspace.trim() : '';
      const thread = typeof body.thread === 'string' ? body.thread.trim() : '';
      if (!workspaceId) return res.status(400).json({ error: 'workspace is required' });
      if (!thread) return res.status(400).json({ error: 'thread is required' });
      const result = await openings.openBoardSide({ workspaceId, thread });
      if (result.queued) return res.status(202).json(result);
      if (!result.ok) return res.status(result.status).json(result);
      return res.status(result.status || 200).json(result);
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
  });

  router.post('/api/board/thread/forward', async (req, res) => {
    try {
      const body = req.body || {};
      const workspaceId = typeof body.workspace === 'string' ? body.workspace.trim() : '';
      const thread = typeof body.thread === 'string' ? body.thread.trim() : '';
      if (!workspaceId) return res.status(400).json({ error: 'workspace is required' });
      if (!thread) return res.status(400).json({ error: 'thread is required' });
      const prepared = await openings.prepareForward({ workspaceId, thread });
      if (!prepared.ok) return res.status(prepared.status).json(prepared);
      let target = 'main';
      let window = prepared.localMain;
      if (!window) {
        const side = sides.list().find(item => item.workspace === prepared.workspace
          && item.side?.parentThread === prepared.thread);
        target = 'side';
        window = side?.id || null;
      }
      if (!window) {
        const main = mainAgent?.resolve?.() || {};
        if (!main.window) return res.status(409).json({
          ok: false, status: 409, error: '这个工作区没有窗口，主 agent 也没设好',
          code: 'main_agent_unavailable', problem: main.problem || 'missing',
        });
        target = 'main_agent';
        window = main.window;
      }
      const result = await deliverBoardForward(prepared, window, target);
      if (!result.ok) return res.status(result.status).json(result);
      return res.status(result.status || 200).json(result);
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
  });

  router.put('/api/workspaces/:id/side-limit', async (req, res) => {
    const limit = req.body?.limit;
    if (!Number.isSafeInteger(limit) || limit < 0) return res.status(400).json({ error: 'limit must be a non-negative safe integer' });
    const before = sides.workspaceState(req.params.id);
    const result = sides.setLimit(req.params.id, limit);
    if (!result.ok) return res.status(result.status).json(result);
    if (before && limit > before.limit) await queue.drain(req.params.id);
    return res.json(sides.workspaceState(req.params.id));
  });

  router.post('/api/workspaces/:id/side-windows', async (req, res) => {
    try {
      const body = req.body || {};
      const result = await openings.open({
        workspaceId: req.params.id,
        topic: body.topic ?? body.thread,
        project: body.project ?? body.projectId,
        body,
      });
      if (!result.ok) return res.status(result.status).json(result);
      return res.status(result.status).json(result);
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  // Says what happened: collected, already collected, not a side, collecting, or kept awake this time.
  router.post('/api/side-windows/:id/collect', async (req, res) => {
    try {
      const result = await sides.collect(req.params.id);
      if (!result.ok) return res.status(result.status).json(result);
      return res.json(result);
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  router.post('/api/side-windows/:id/resume', async (req, res) => {
    const result = await sides.resume({ id: req.params.id });
    if (!result.ok) return res.status(result.status).json(result);
    return res.json(result);
  });

  return router;
}

module.exports = { createSideWindowsRouter };
