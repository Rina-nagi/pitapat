'use strict';

function createSideQueue({ sides, openings, rosterStore, say = () => {}, failMessage = null }) {
  const waiting = new Map();
  let waitingOrder = [];
  const workspaceDrains = new Map();
  const waitingListeners = [];

  const keyFor = (workspace, thread) => `${workspace}|${thread}`;

  function workspaceOf(entry) {
    return entry.workspace
      || rosterStore.roster.find((agent) => agent.id === entry.parentId)?.workspace
      || null;
  }

  function addMessage(entry, message) {
    if (message.signal) {
      message.signal.queued = true;
      const index = entry.messages.findIndex(item => item.signal?.kind === message.signal.kind);
      if (index >= 0) {
        entry.messages[index].signal.discard();
        entry.messages[index] = message;
        return;
      }
    }
    entry.messages.push(message);
  }

  function add(entry, message = null) {
    const workspace = workspaceOf(entry);
    const key = keyFor(workspace, entry.thread);
    const current = waiting.get(key);
    if (current) {
      if (message) addMessage(current, message);
      else current.requested = true;
      return false;
    }
    const next = { ...entry, workspace, sideId: entry.sideId || null,
      requested: !message, messages: [], since: Date.now(), draining: false };
    if (message) addMessage(next, message);
    waiting.set(key, next);
    waitingOrder.push(key);
    announce(workspace);
    return true;
  }

  function announce(workspace) {
    for (const listener of waitingListeners) listener(workspace);
  }

  function enqueueMessage(entry, message) {
    add(entry, message);
  }

  function enqueueRequest(entry) {
    return add(entry);
  }

  function remove(key) {
    const entry = waiting.get(key);
    if (!entry) return null;
    waiting.delete(key);
    waitingOrder = waitingOrder.filter((item) => item !== key);
    return entry;
  }

  function has(workspace, thread) {
    return waiting.get(keyFor(workspace, thread)) || null;
  }

  function hasWorkspace(workspace) {
    return waitingOrder.some((key) => waiting.get(key)?.workspace === workspace);
  }

  function waitingIn(workspace) {
    return waitingOrder.filter((key) => {
      const entry = waiting.get(key);
      return entry?.workspace === workspace && !entry.draining;
    }).length;
  }

  function openingIn(workspace) {
    return waitingOrder.map((key) => waiting.get(key))
      .filter((entry) => entry?.workspace === workspace && entry.draining)
      .map((entry) => entry.thread);
  }

  function workspaceBusy(workspace) {
    return hasWorkspace(workspace) || workspaceDrains.has(workspace);
  }

  function orderRefsOf(entry, messages) {
    return [...new Set([
      ...(entry.orderRefs || []),
      ...messages.map((m) => m.record?.message?.orderRef?.id).filter(Boolean),
    ])];
  }

  // 心跳、拍醒、家桥递的话都经 sendResumeRound 发进窗口，它会先认领挂在窗口上的开场：
  // 这几种把开场挂在窗口上，叫回的调用方超时走开了开场也丢不了。
  function holdsOpening(item) {
    return Boolean(item?.signal || item?.homeDelivery);
  }

  // 家桥递的待递落盘、心跳那路不落：家桥递的接回跑完时叫它的那一处还在等，开场就收回来
  // 交给它，跟着待递一起落盘（重开 App 也还在）。
  function handsBack(item) {
    return Boolean(item?.homeDelivery);
  }

  // The workspace FIFO orders who gets a free seat; a side already awake takes none.
  function sideAwake(entry) {
    const side = rosterStore.roster.find((agent) => agent.id === entry.sideId)?.side;
    return Boolean(side) && side.collected !== true;
  }

  async function occupy(entry, cancelled, message, withMessage = false, attempt = null) {
    if (cancelled()) return { ok: false, status: 408, code: 'cancelled' };
    const workspace = workspaceOf(entry);
    const current = has(workspace, entry.thread);
    const othersWaiting = hasWorkspace(workspace);
    if (current || (othersWaiting && !sideAwake(entry))) {
      if (message) enqueueMessage(entry, message);
      else enqueueRequest(entry);
      return { ok: true, status: 202, queued: true, entry: has(workspace, entry.thread) };
    }
    const refs = orderRefsOf(entry, message ? [message] : []);
    // Past the line only because it takes no seat: collected meanwhile, it goes back in line.
    const result = await openings.openSide({
      ...entry, workspace, noSeat: othersWaiting, withMessage: Boolean(message) || withMessage,
      acceptSide: id => !message?.existingSideId || message.existingSideId === id,
      ...(holdsOpening(message) && { holdOpening: () => true }),
      ...(handsBack(message) && { handBack: true }),
      ...(message?.signal && { cancelResume: true }),
    }, refs, cancelled, attempt);
    if (result?.code !== 'side_limit') return result;
    if (cancelled()) return { ok: false, status: 408, code: 'cancelled' };
    if (message) enqueueMessage(entry, message);
    else enqueueRequest(entry);
    return { ok: true, status: 202, queued: true, entry: has(workspace, entry.thread) };
  }

  function serialize(workspace, work) {
    const previous = workspaceDrains.get(workspace) || Promise.resolve();
    const run = previous.then(work);
    const tail = run.catch(() => {});
    workspaceDrains.set(workspace, tail);
    void tail.finally(() => {
      if (workspaceDrains.get(workspace) === tail) workspaceDrains.delete(workspace);
    });
    return run;
  }

  function place(entry, { cancelled = () => false, message = null, withMessage = false, timing: attempt = null } = {}) {
    const current = has(workspaceOf(entry), entry.thread);
    if (current) {
      if (cancelled()) return Promise.resolve({ ok: false, status: 408, code: 'cancelled' });
      add(entry, message);
      return Promise.resolve({ ok: true, status: 202, queued: true, entry: current });
    }
    const workspace = workspaceOf(entry);
    // 这个工作区还有一趟在跑（队尾没落）：这一下得排在它后面。等出来的结果是它给的，
    // 但「这一趟是在等别人」跟着结果出去——重试的那一趟靠它认出自己接上了首趟。
    const waited = workspaceDrains.has(workspace);
    return serialize(workspace, () => occupy(entry, cancelled, message, withMessage, attempt))
      .then((result) => (waited && result && typeof result === 'object' ? { ...result, waited: true } : result));
  }

  async function foreground(entry, failure) {
    const fallbackId = openings.fallbackWindow?.(entry.workspace) || null;
    for (const item of entry.messages) {
      if (item.signal) item.enqueue(null, failure);
      else if (failMessage) await failMessage(item, {
        ...failure,
        attempts: 1,
        workspace: entry.workspace,
        sourceId: entry.sideId || entry.parentId,
        fallbackId,
        destination: entry.thread,
      });
      else if (fallbackId) item.enqueue(fallbackId);
    }
  }

  function label(entry) {
    const ids = entry.messages
      .map((item) => item.record.message?.orderRef?.id)
      .filter(Boolean)
      .join(',');
    return ids || '开窗请求';
  }

  function emptyAfterExpiry(entry) {
    entry.messages = entry.messages.filter(item => {
      if (!item.signal || item.signal.keep()) return true;
      item.signal.discard();
      return false;
    });
    return !entry.requested && entry.messages.length === 0;
  }

  async function deliver(entry, result) {
    let opening = result.opening;
    for (const item of entry.messages) {
      if (item.existingSideId && item.existingSideId !== result.id) {
        await foreground({ ...entry, messages: [item] }, { type: 'fail', step: 'resume', code: 'side_missing' });
        continue;
      }
      item.enqueue(result.id || entry.sideId, null, item.signal ? null : opening);
      if (!item.signal) opening = null;
    }
  }

  async function reportDrainFailure(entry, error) {
    const step = entry.sideId ? 'resume' : 'open_side';
    if (!entry.messages.length || !failMessage) {
      const fallback = entry.messages.length ? '整组进前台' : '取消开窗';
      say(`分窗失败（${label(entry)}，在${step}排队恢复：${error.code || error.name}）——${fallback}`);
    }
    try {
      await foreground(entry, { type: 'fail', error, step, code: error.code });
    } catch (failure) {
      const reason = failure?.code || failure?.message || failure?.name || 'Error';
      say(`分窗排队失败处理异常（${label(entry)}：${reason}）`);
    }
  }

  async function drainEntry(key, entry) {
    if (entry.draining) return;
    const cancelled = () => emptyAfterExpiry(entry);
    if (cancelled()) { remove(key); return; }
    entry.draining = true;
    try {
      const refs = orderRefsOf(entry, entry.messages);
      const attempt = entry.messages.map(item => item.timing).find(Boolean) || null;
      const result = await openings.openSide({ ...entry, withMessage: entry.messages.length > 0 || entry.withMessage === true,
        acceptSide: id => entry.requested || entry.messages.some(item => !item.existingSideId || item.existingSideId === id),
        ...(entry.messages.some(holdsOpening) && { holdOpening: () => holdsOpening(entry.messages[0]) }),
        ...(handsBack(entry.messages[0]) && { handBack: true }),
        ...(entry.messages.some(item => item.signal) && { cancelResume: true }),
      }, refs, cancelled, attempt);
      if (cancelled()) { remove(key); return; }
      if (result?.code === 'side_limit') return;
      remove(key);
      if (result?.ok) await deliver(entry, result);
      else {
        const error = new Error(result?.error || `open side failed ${result?.status}`);
        error.code = result?.code || `http_${result?.status}`;
        await reportDrainFailure(entry, error);
      }
    } catch (error) {
      remove(key);
      if (!cancelled()) await reportDrainFailure(entry, error);
    } finally {
      entry.draining = false;
      if (waiting.get(key) === entry) announce(entry.workspace);
    }
  }

  function drain(workspace) {
    return serialize(workspace, async () => {
      const attempted = new Set();
      while (true) {
        let next = null;
        for (const key of waitingOrder) {
          const entry = waiting.get(key);
          if (!entry || attempted.has(entry)) continue;
          if (workspace && entry.workspace && entry.workspace !== workspace) continue;
          next = { key, entry };
          break;
        }
        if (!next) break;
        attempted.add(next.entry);
        await drainEntry(next.key, next.entry);
      }
    });
  }

  function queued() {
    return waitingOrder.map((key) => {
      const entry = waiting.get(key);
      return {
        parent: entry.parentId || null,
        workspace: entry.workspace,
        thread: entry.thread,
        count: entry.messages.length,
        since: new Date(entry.since).toISOString(),
      };
    });
  }

  return {
    enqueueMessage, enqueueRequest, place, has, hasWorkspace, waitingIn, openingIn, workspaceBusy,
    onCollected: (_id, workspace) => drain(workspace), drain, queued,
    onWaiting: (listener) => { waitingListeners.push(listener); },
  };
}

module.exports = { createSideQueue };
