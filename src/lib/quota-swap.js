'use strict';

const runners = require('./runners');
const { windowBrain, sameBrain } = require('./order-brain');
const { selectMouseWindow } = require('./mouse-window-target');
const { DEFAULT_TIMEOUT_MS } = require('./session-handoff');
const { quotaSwapMessage, quotaSwapReason } = require('./quota-swap-message');
const { overLine, lastReset } = require('./quota-line');
const quotaSwapTarget = require('./quota-swap-target');

function createQuotaSwap({ manager, rosterStore, quotaStore, store, fallback, workspaceBrain,
  brainSwitch, describeTarget, holdAtLine, postDm, say }, { now = Date.now, clock = globalThis, intervalMs = 60_000 } = {}) {
  let stopped = false, started = false, timer = null;
  let work = Promise.resolve();
  const brainProfile = cfg => runners.quotaProfileFor(cfg, manager.instances.get(cfg.id)?.runner.billing);
  const profile = cfg => quotaStore.forWindow(brainProfile(cfg));
  const find = (data, id) => data.swaps.find(row => Object.hasOwn(row.windows, id));
  const key = row => `${row.workspace}\n${row.provider}${row.account ? `/${row.account}` : ''}`;
  // A switch is only worth starting when the window can come back afterwards (E-1
  // re-forges a session with the old brain). Same fact the switch itself asks for.
  const restorable = cfg => typeof runners.washProfileFor(cfg)?.forge === 'function';
  const quotaAtLine = (cfg, at) => overLine(profile(cfg), at, brainProfile(cfg).quotaWindow, now());

  function notify(row, kind, detail = {}) {
    if (stopped) return;
    const window = selectMouseWindow(manager.list().filter(cfg => cfg.workspace === row.workspace), manager);
    if (!window) { say('warn', `工作区 ${row.workspace} 没有窗口，额度换模型告知未送`); return; }
    const space = rosterStore.workspaces.find(cfg => cfg.id === row.workspace);
    const collected = Object.entries(row.windows).filter(([, item]) => item.state === 'collected')
      .map(([id]) => manager.get(id)?.displayName || id);
    const content = quotaSwapMessage({ name: window.displayName || window.id,
      workspace: space?.displayName || row.workspace, swap: row, kind, collected, ...detail });
    try {
      void Promise.resolve(postDm(window.id, content)).catch(error => {
        if (!stopped) say('warn', `额度换模型私聊未送到（${error.code || error.message}）`);
      });
    } catch (error) { say('warn', `额度换模型私聊未送到（${error.code || error.message}）`); }
  }

  function mutate(change) {
    if (stopped) return;
    const returned = [];
    const result = store.update(data => {
      const result = change(data);
      for (const row of data.swaps) {
        if (row.returned.length && !row.returnNotified
            && Object.values(row.windows).every(window => window.state === 'collected')) {
          row.returnNotified = true;
          returned.push(structuredClone(row));
        }
      }
      data.swaps = data.swaps.filter(row => Object.keys(row.windows).length);
      return result;
    });
    for (const row of returned) notify(row, 'returned');
    return result;
  }

  function outcome(id, result, announce = true) {
    let failure = null, stop = null;
    mutate(data => {
      const row = find(data, id), window = row?.windows[id];
      if (!window) return;
      const returning = window.state === 'returning'
        || (window.state === 'collected' && result.ok && sameBrain(result.to, window.from));
      if (['superseded', 'removed', 'cancelled'].includes(result.reason)) {
        delete row.windows[id];
      } else if (result.reason === 'collected') {
        if (window.state !== 'failed') window.state = 'collected';
      } else if (result.ok) {
        if (returning) {
          row.returned.push(manager.get(id)?.displayName || id);
          delete row.windows[id];
        } else {
          if (window.state !== 'collected') window.state = 'away';
          if (result.to) window.to = result.to;
          window.reason = null;
        }
      } else {
        window.state = returning ? 'returning' : 'failed';
        window.reason = quotaSwapReason(result.reason);
        say('warn', `额度${returning ? '换回' : '换走'}未成：${id}（${result.reason || 'failed'}）`);
        if (!window.failureNotified) {
          window.failureNotified = true;
          if (!returning) stop = row;
          if (announce) failure = { row: structuredClone(row), window: manager.get(id)?.displayName || id,
            reason: { code: window.reason, returning }, carried: result.carried };
        }
      }
    });
    if (failure) notify(failure.row, 'failure', failure);
    const cfg = stop && manager.get(id);
    if (cfg && quotaStore.sameQuota(profile(cfg), stop)) stopAtLine(cfg, stop.fallback.at);
  }

  function submit(id, returning, announce = true) {
    const row = find(store.read(), id), window = row?.windows[id];
    if (!window || stopped) return { ok: false, reason: 'removed' };
    let body = window.restoreBody;
    if (!returning) {
      const restore = describeTarget(id, window.restoreBody);
      if (!restore.ok) {
        say('warn', `窗口 ${id} 无法原样换回（${restore.reason}）`);
        const result = { ok: false, reason: 'unrestorable' };
        outcome(id, result, announce);
        return result;
      }
      body = { ...workspaceBrain.toWindowConfig(row.fallback.brain),
        permissions: window.restoreBody.permissions, effort: window.restoreBody.effort };
    }
    mutate(data => {
      const item = find(data, id)?.windows[id];
      if (!item) return;
      item.state = returning ? 'returning' : 'switching';
      item.reason = null;
    });
    const result = brainSwitch.queue(id, body, { by: 'quota', timeoutMs: DEFAULT_TIMEOUT_MS });
    if (!result.ok) outcome(id, result, announce);
    return result;
  }

  function due(row) {
    if (now() < Date.parse(row.resetsAt)) return false;
    const origin = runners.quotaProfileFor(Object.values(row.windows)[0].restoreBody, 'subscription');
    const still = overLine(quotaStore.forWindow(origin), row.fallback.at, origin.quotaWindow, now());
    if (still.length) mutate(data => { const item = data.swaps.find(item => key(item) === key(row)); if (item) item.resetsAt = lastReset(still); });
    return !still.length;
  }

  function reconcile(id) {
    const row = find(store.read(), id), window = row?.windows[id], cfg = manager.get(id);
    if (!window || window.state === 'failed') return;
    if (cfg?.side?.collected) {
      mutate(data => { const item = find(data, id)?.windows[id]; if (item) item.state = 'collected'; });
      return;
    }
    let action = 'remove';
    if (cfg && cfg.transport === 'local') {
      const current = windowBrain(cfg);
      if (window.state === 'returning') {
        const restored = describeTarget(id, window.restoreBody);
        if (restored.ok && sameBrain(current, restored.to)) action = 'returned';
        else if (sameBrain(current, window.to)) action = due(row) ? 'back' : 'away';
      } else if (sameBrain(current, window.to)) action = 'away';
      else if (profile(cfg).billing === 'subscription' && quotaStore.sameQuota(profile(cfg), row)) {
        action = due(row) ? 'remove' : 'out';
      }
    }
    if (action === 'returned') return outcome(id, { ok: true, to: window.from });
    if (action === 'out' || action === 'back') return submit(id, action === 'back');
    mutate(data => {
      const item = find(data, id);
      if (!item) return;
      if (action === 'away') item.windows[id].state = 'away';
      else delete item.windows[id];
    });
    if (action === 'away' && due(row)) submit(id, true);
  }

  function stopAtLine(cfg, at) {
    const over = quotaAtLine(cfg, at);
    return over.length > 0 && holdAtLine(cfg, profile(cfg), over, at);
  }

  function observeAway(trigger) {
    for (const row of store.read().swaps) {
      const due = Object.entries(row.windows).filter(([id, window]) => {
        const cfg = manager.get(id);
        return cfg && !cfg.side?.collected && ['away', 'returning'].includes(window.state) && sameBrain(windowBrain(cfg), window.to)
          && quotaStore.sameQuota(profile(cfg), trigger) && quotaAtLine(cfg, row.fallback.at).length;
      });
      for (const [id] of due) stopAtLine(manager.get(id), row.fallback.at);
      if (due.length && !row.backupNotified) {
        mutate(data => { const item = data.swaps.find(item => key(item) === key(row)); if (item) item.backupNotified = true; });
        notify(row, 'backup');
      }
    }
  }

  function blockedNotice(row, over, reason) {
    if (store.read().notices.some(item => item.workspace === row.workspace
        && quotaStore.sameQuota(item, row) && item.resetsAt === row.resetsAt)) return;
    mutate(data => data.notices.push({ workspace: row.workspace, ...(row.account ? { account: row.account } : {}),
      provider: row.provider, resetsAt: row.resetsAt }));
    notify(row, 'blocked', { over, reason });
  }

  function routeAtLine(space, setting, trigger, windows, reason) {
    if (!windows.length) return;
    const over = quotaAtLine(windows[0], setting.at);
    const row = { workspace: space.id, provider: trigger.provider,
      ...(trigger.account ? { account: trigger.account } : {}),
      resetsAt: lastReset(over), fallback: setting,
      windows: {}, returned: [], returnNotified: false, backupNotified: false };
    if (reason) {
      const held = windows.filter(cfg => stopAtLine(cfg, setting.at));
      if (reason !== 'same' && held.length) blockedNotice(row, over, reason);
      return;
    }
    if (store.read().swaps.some(current => key(current) === key(row))) return;
    for (const cfg of windows) {
      const body = { ...workspaceBrain.toWindowConfig(setting.brain), permissions: cfg.permissions, effort: cfg.effort || '' };
      const target = describeTarget(cfg.id, body);
      row.windows[cfg.id] = { state: 'switching', from: windowBrain(cfg), to: target.ok ? target.to : windowBrain(cfg),
        restoreBody: store.capture(cfg), reason: null, failureNotified: false };
    }
    mutate(data => data.swaps.push(row));
    const queued = [], refused = [];
    for (const cfg of windows) {
      const result = submit(cfg.id, false, false);
      if (result.ok) queued.push(cfg.displayName || cfg.id);
      else refused.push({ name: cfg.displayName || cfg.id, reason: result.reason });
    }
    notify(row, 'away', { over, queued, refused });
  }

  async function observeSpace(space, trigger) {
    const setting = fallback.read(space.id);
    if (!setting) return;
    const candidates = () => {
      const swaps = store.read();
      return manager.list().filter(cfg => cfg.workspace === space.id && cfg.transport === 'local'
        && !cfg.side?.collected && !find(swaps, cfg.id) && quotaStore.sameQuota(profile(cfg), trigger)
        && quotaAtLine(cfg, setting.at).length);
    };
    const initial = candidates();
    for (const cfg of initial) if (!restorable(cfg)) stopAtLine(cfg, setting.at);
    if (!initial.some(restorable)) return;
    const stillConfigured = () => !stopped && JSON.stringify(fallback.read(space.id)) === JSON.stringify(setting);
    const target = await quotaSwapTarget({ setting, trigger, quotaStore, workspaceBrain, manager, now, stillConfigured });
    if (target && stillConfigured()) routeAtLine(space, setting, trigger, candidates().filter(restorable), target.reason);
  }

  async function observe(trigger) {
    observeAway(trigger);
    for (const space of rosterStore.workspaces) {
      if (stopped) return;
      await observeSpace(space, trigger);
    }
  }

  async function refreshDue() {
    if (!store.read().swaps.some(row => Date.parse(row.resetsAt) <= now())) return;
    try { await manager.refreshQuotas(); }
    catch (error) { if (!stopped) say('warn', `换回前额度未刷到，信原重置时刻（${error.code || error.message}）`); }
  }

  function processDue() {
    if (stopped) return;
    mutate(data => { data.notices = data.notices.filter(row => Date.parse(row.resetsAt) > now()); });
    for (const row of store.read().swaps.filter(row => due(row))) {
      for (const id of Object.keys(row.windows)) {
        const current = find(store.read(), id)?.windows[id];
        if (!current) continue;
        if (current.state === 'failed' || !manager.get(id)) {
          mutate(data => { const item = find(data, id); if (item) delete item.windows[id]; });
        } else if (current.state === 'switching') {
          const result = brainSwitch.cancel(id);
          if (result.cancelled && result.reason !== 'running') {
            mutate(data => { const item = find(data, id); if (item) delete item.windows[id]; });
          }
        } else if (current.state === 'away') reconcile(id);
        else if (current.state === 'returning' && current.reason) submit(id, true);
      }
    }
  }

  async function tickRecords() {
    await refreshDue();
    processDue();
  }

  function schedule(action) {
    work = work.then(() => { if (!stopped) return action(); }).catch(error => {
      if (!stopped) say('warn', `额度换模型这一拍未完成（${error.code || error.message}）`);
    });
    return work;
  }
  const onQuota = event => { if (event.provider) void schedule(() => observe(event)); };
  const onDone = event => {
    if (stopped) return;
    if (event.by === 'manual' && event.ok) {
      mutate(data => { const row = find(data, event.agent); if (row) delete row.windows[event.agent]; });
    } else if (event.by === 'quota') outcome(event.agent, event);
  };
  const onRemoved = event => {
    if (!stopped) mutate(data => { const row = find(data, event.agent); if (row) delete row.windows[event.agent]; });
  };
  const onCollect = event => {
    if (!stopped && event.phase === 'end') mutate(data => {
      const window = find(data, event.agent)?.windows[event.agent];
      if (window && window.state !== 'failed') window.state = 'collected';
    });
  };
  const onRoster = () => queueMicrotask(() => {
    if (stopped) return;
    const ids = store.read().swaps.flatMap(row => Object.keys(row.windows).filter(id =>
      row.windows[id].state === 'collected' && !manager.get(id)?.side?.collected));
    if (!ids.length) return;
    void schedule(async () => {
      await refreshDue();
      if (!stopped) for (const id of ids) reconcile(id);
    });
  });
  function start() {
    if (started || stopped) return;
    started = true;
    void schedule(async () => {
      await refreshDue();
      if (stopped) return;
      for (const row of store.read().swaps) for (const [id, window] of Object.entries(row.windows)) {
        if (['switching', 'returning'].includes(window.state)
            || (window.state === 'collected' && !manager.get(id)?.side?.collected)) reconcile(id);
      }
      processDue();
    });
    timer = clock.setInterval(() => { void schedule(tickRecords); }, intervalMs);
    timer?.unref?.();
  }
  function stop() {
    stopped = true;
    clock.clearInterval(timer);
    manager.off('quota', onQuota);
    manager.off('brain-switch:done', onDone);
    manager.off('agent:removed', onRemoved);
    manager.off('side:collect', onCollect);
    manager.off('roster:local', onRoster);
    manager.off('manager:destroy', stop);
  }
  manager.on('quota', onQuota);
  manager.on('brain-switch:done', onDone);
  manager.on('agent:removed', onRemoved);
  manager.on('side:collect', onCollect);
  manager.on('roster:local', onRoster);
  manager.on('manager:destroy', stop);
  return { start, stop, tick: () => schedule(tickRecords), settled: () => work };
}

module.exports = { createQuotaSwap };
