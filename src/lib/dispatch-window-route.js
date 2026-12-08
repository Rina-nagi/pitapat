'use strict';

function createDispatchWindowRoute({ manager, identity, config, getRouter, say, hub }) {
  async function reportOrderFailure({ orderId, workspace, thread, reason }) {
    const mouse = (config.workspaces || []).find(item => item.id === workspace)?.displayName || workspace;
    const line = `工单 ${orderId} 派给 ${mouse}，但没能在「${thread || '未挂线'}」线上打开副窗：${reason}。单的状态没有变化。`;
    say('warn', line, { agent: workspace });
    hub.post({ role: 'system', content: line, sender: 'system', error: true, archiveType: 'error',
      extraMeta: { mentions: [] } });
  }

  function failureReporter(router, { workspace, sourceId, text, sender, orderId, eventName }) {
    return failure => router.reportFailure?.({
      record: { kind: 'group', message: {
        content: text, sender,
        ...(orderId ? { orderRef: { id: orderId } } : {}),
      } },
    }, { ...failure, workspace, sourceId }, eventName);
  }

  async function routeWorkspace(id, text, senderDisplay, opts, dispatchTo) {
    const original = identity.resolveWindow(id, manager);
    const originalSelected = original && identity.originalStatus(original, manager) !== null;
    if (originalSelected && (!opts.orderRef?.id || !original.workspace)) {
      return { handled: true, result: await dispatchTo(original.id, text, senderDisplay, opts) };
    }
    if (!opts.orderRef?.id) return null;
    const workspace = originalSelected ? original.workspace : identity.workspaceIdOf(id);
    const router = getRouter();
    if (!workspace || !router?.routeWorkspace) return null;
    const deliver = (dest, _failure, prefix) => dispatchTo(dest, text, senderDisplay, {
      reDispatch: opts.reDispatch, freshness: opts.freshness, caller: opts.caller,
      sender: opts.sender, immediateInterjection: opts.immediateInterjection,
      recordOrder: opts.orderRef.record === true, recordOrderId: opts.orderRef.id,
      deliveryContent: opts.deliveryContent, prefix,
    });
    const reportFailure = failureReporter(router, {
      workspace, sourceId: null, text, sender: opts.sender || senderDisplay,
      orderId: opts.orderRef.id, eventName: '派单没开出副窗',
    });
    const route = await router.routeWorkspace(
      workspace, opts.orderRef.id, deliver, reportOrderFailure,
      { content: text, sender: opts.sender || senderDisplay, reportFailure },
    );
    if (route?.queued || !route?.id) return { handled: true, result: '' };
    return { handled: true, result: await deliver(route.id, null, route.opening) };
  }

  async function routeWindow(id, cfg, text, senderDisplay, opts, dispatchTo) {
    const router = getRouter();
    const reportFailure = router && failureReporter(router, {
      workspace: cfg.workspace, sourceId: id, text, sender: opts.sender || senderDisplay,
      orderId: opts.orderRef?.id, eventName: '消息送不进去',
    });
    const context = { content: text, sender: opts.sender || senderDisplay,
      orderId: opts.orderRef?.id, mouseTarget: opts.mouseTarget === true, reportFailure };
    if (router?.routeGroup && !opts.orderRef?.id) {
      return router.routeGroup(id, (dest, _failure, prefix) => dispatchTo(dest, text, senderDisplay, {
        ...opts, mouseTarget: false, windowRouted: true, prefix,
      }), context);
    }
    let target = id, opening;
    if (router) {
      let route = null;
      if (cfg.side && !opts.mouseTarget) {
        if (cfg.side.collected !== true) route = { id: cfg.id };
        else try {
          route = await router.routeSide(cfg.side.parent, id, (dest, _failure, prefix) => dispatchTo(
            dest, text, senderDisplay, {
              reDispatch: opts.reDispatch, freshness: opts.freshness, caller: opts.caller,
              sender: opts.sender, immediateInterjection: opts.immediateInterjection,
              recordOrder: opts.orderRef?.record === true, recordOrderId: opts.orderRef?.id,
              deliveryContent: opts.deliveryContent, prefix,
            },
          ), context);
        } catch (error) {
          const fallbackId = router.fallbackForSide?.(id) || null;
          say('warn', `接回副窗 ${id} 抛错（${error.message}）${fallbackId ? '——进当前主窗' : '——找不到窗口'}`, { agent: id });
          if (!fallbackId) reportFailure?.({ type: 'fail', error, step: 'resume', code: error.code });
          route = { id: fallbackId };
        }
      } else if (opts.orderRef?.id) {
        try {
          route = await router.routeOrder(id, opts.orderRef.id, (dest, _failure, prefix) => dispatchTo(
            dest, text, senderDisplay, {
              reDispatch: opts.reDispatch, freshness: opts.freshness, caller: opts.caller,
              sender: opts.sender, immediateInterjection: opts.immediateInterjection,
              recordOrder: opts.orderRef.record === true, recordOrderId: opts.orderRef.id,
              deliveryContent: opts.deliveryContent, prefix,
            },
          ), context);
        } catch (error) {
          say('warn', `分窗查表抛错（${opts.orderRef.id}：${error.name}）——找当前窗口`, { agent: id });
        }
      } else if (cfg.side?.collected === true) {
        try {
          route = await router.routeSide(cfg.side.parent, id, (dest, _failure, prefix) => dispatchTo(
            dest, text, senderDisplay, {
              reDispatch: opts.reDispatch, freshness: opts.freshness, caller: opts.caller,
              sender: opts.sender, immediateInterjection: opts.immediateInterjection,
              deliveryContent: opts.deliveryContent, prefix,
            },
          ), context);
        } catch (error) {
          const fallbackId = router.fallbackForSide?.(id) || null;
          say('warn', `接回副窗 ${id} 抛错（${error.message}）${fallbackId ? '——进当前主窗' : '——找不到窗口'}`, { agent: id });
          if (!fallbackId) reportFailure?.({ type: 'fail', error, step: 'resume', code: error.code });
          route = { id: fallbackId };
        }
      }
      if (route?.failure) reportFailure?.(route.failure);
      if (route?.queued) return { queued: true };
      if (route && !route.id) return { queued: true };
      if (route?.id) { target = route.id; opening = route.opening; }
    }
    return { id: target, ...(opening ? { opening } : {}) };
  }

  return { routeWorkspace, routeWindow };
}

module.exports = { createDispatchWindowRoute };
