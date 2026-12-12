'use strict';

// side-window.js — a second window for the same mouse, holding one branch
// thread: open, collect after merge or an hour idle, resume later.

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const washDirectories = require('../../kit/core/wash-dirs/washDirectories');
const { validateAgents } = require('../config');
const briefing = require('./side-briefing');
const { createSideThreads, sideDisplayName } = require('./side-threads');
const { createSideResume } = require('./side-resume');
const { sideLimitFor, isSideRow, capacityTaken } = require('./side-capacity');
const washSession = require('./session-wash');
const { washProfileFor } = require('./runners');
const { metadata: handoffMetadata, replaceWithHeader } = require('./handoff-file');
const { buildIdentity, mouseNameOf } = require('./identity');
const { windowBrain } = require('./order-brain');
const { pickSides, collectedPage, collectedCount, collectedClock } = require('./side-window-page');
const midSessionChange = require('./midSessionChange');

const SIDE_IDLE_MS = 60 * 60 * 1000;
const COLLECT_TIMEOUT_MS = 5 * 60 * 1000;
// What collect() answers. Only the manual collect route reads it; the idle hour,
// the merged-order collect and the seat reclaim ignore it.
const COLLECT_REPLY = {
  collected: { ok: true },
  already: { ok: true, already: true },
  unknown: { ok: false, status: 404, code: 'unknown_side_window', error: '认不出这个副窗编号（不是副窗也算）' },
  collecting: { ok: false, status: 409, code: 'collect_in_flight', error: '这个副窗正在收，等这一趟落定' },
  deferred: { ok: false, status: 409, code: 'collect_deferred' },
};

function homeIdFor(parentHomeId, windowId) {
  return `${parentHomeId}-s${windowId.replaceAll('-', '').slice(0, 8)}`;
}

function suffixedMainId(baseId, windowId) {
  const suffix = `-m${createHash('sha256').update(windowId, 'utf8').digest('hex').slice(0, 8)}`;
  return `${baseId.slice(0, 64 - suffix.length)}${suffix}`;
}

function mainHomeIdentityFor(homeIdentity, windowId, mains) {
  if (!mains.some(window => window.homeIdentity?.id === homeIdentity.id)) return { ...homeIdentity };
  return { id: suffixedMainId(homeIdentity.id, windowId), aliases: [] };
}

// The address `window` gets under workspace identity `to`, when its current
// one is exactly what the formulas above derive from `from`; null for any other
// address (typed by hand, or derived under some earlier identity).
function rederivedHomeIdentity(window, from, to) {
  const id = window.homeIdentity?.id;
  if (!id || !from?.id || !to?.id) return null;
  if (window.side) {
    return id === homeIdFor(from.id, window.id) ? { ...window.homeIdentity, id: homeIdFor(to.id, window.id) } : null;
  }
  if (id === from.id) return { ...to };
  return id === suffixedMainId(from.id, window.id) ? { id: suffixedMainId(to.id, window.id), aliases: [] } : null;
}

function rawOf(roster, id) {
  return (roster || []).find((agent) => agent.id === id) || null;
}

// Stamps the collect handoff in place — same header, same quiet-failure
// policy as the wash path: whatever blocks the stamp lands as one logbook
// line, never the collect.
function stampHandoffHeader(fsImpl, handoffPath, rt, collectAt, say) {
  let handoff;
  try {
    handoff = washSession.readHandoff(fsImpl, handoffPath, collectAt);
  } catch (error) {
    say(`收副窗：交接盖抬头跳过（读文件 ${error.washReason || error.code || error.name || 'Error'}）`);
    return;
  }
  let file;
  try {
    const p = rt?.currentSessionFile?.();
    file = typeof p === 'string' && path.isAbsolute(p) && fsImpl.statSync(p).isFile() ? p : null;
  } catch { file = null; }
  if (!file) {
    say('收副窗：交接盖抬头跳过（记录路径拿不到）');
    return;
  }
  const headed = replaceWithHeader(fsImpl, handoffPath, handoff,
    handoffMetadata(rt, file, Date.now(), collectAt));
  if (headed.error) {
    say(`收副窗：交接盖抬头失败（${headed.error.code || headed.error.name || 'Error'}）`);
  }
}

async function briefingContext(threads, { parent, branchThread, parentThread, sideName, homeKind = null, groupReplyHint },
  attempt = null, parentRead = undefined) {
  // 读家那几下每一下报一声（口子、字节、成没成）；本机没配家桥的不报。
  const meter = (name) => {
    const end = threads.homeBridge ? attempt?.station(name) : null;
    return end ? (info) => end(info) : null;
  };
  // 这条线上的单：哪一行带着（{id,title,status}，和 threadOrders 过滤出来的一样）就用它，
  // 传进来的那一行和这一下真读回的主线行都算；都没有才退回整份拉全部工单再按线过滤。
  const carried = (row) => (Array.isArray(row?.orders) ? row.orders : null);
  const [branchRow, parentRow] = await Promise.all([
    threads.getThread(branchThread, meter('branch_read')).catch(() => null),
    parentRead === undefined
      ? threads.getThread(parentThread, meter('main_read')).catch(() => null)
      : Promise.resolve(parentRead),
  ]);
  const orders = carried(parentRead) || carried(parentRow)
    || await threads.threadOrders(parentThread, meter('orders_read')).catch(() => []);
  return {
    name: parent.displayName || parent.id,
    sideName,
    branch: branchThread,
    branchThread: branchRow,
    parentThread: parentRow || { name: parentThread },
    orders,
    homeName: parent.homeIdentity?.id || null,
    homeKind,
    groupReplyHint,
  };
}

function withTimeout(work, timeoutMs) {
  let timer;
  return Promise.race([
    work,
    new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}

function createSideWindows({ manager, rosterStore, store, homeBridge, logbook,
  now = () => Date.now(), timers = null, collectTimeoutMs = COLLECT_TIMEOUT_MS,
  onCollect = null, createThread = null, threadReads = null, timing = null }) {
  // unref lives here, not in the injectable clock: an injected timer can
  // substitute the wait itself but can never mask a missing unref.
  const setTimer = (fn, ms) => {
    const handle = (timers?.setTimeout || setTimeout)(fn, ms);
    handle.unref?.();
    return handle;
  };
  const clearTimer = (t) => (timers?.clearTimeout || clearTimeout)(t);
  const idleTimers = new Map();
  const collecting = new Set();
  const collectedTimes = collectedClock(rosterStore.roster);

  function say(text) {
    logbook?.append({ level: 'info', kind: 'side-window', text }, { mirror: false });
  }

  function sideCfgOf(id) {
    const cfg = manager.get(id);
    return cfg && cfg.side ? cfg : null;
  }

  const threads = createSideThreads({ store, homeBridge, threadReads, createThread, say });
  const { getThread, writeHolder } = threads;
  const { resume, prepare, undo, resuming, noteDelivery } = createSideResume({ manager, rosterStore, threads,
    homeBridge, sideCfgOf, collecting, commitSide, briefingContext, sendFirst, isIdleNow, armIdle, say, timing });
  // 窗口每收下一条话，manager 都在这里报一声；收不收回只由 side-resume 那一个数说了算。
  manager.onSideDelivery = (id, opts) => noteDelivery(id, opts);

  function commitSide(id, mutate) {
    const roster = rosterStore.roster.map((agent) => (agent.id === id ? mutate({ ...agent }) : agent));
    rosterStore.commitRoster(roster, rosterStore.workspaces, (agents) => {
      const cfg = agents.find((agent) => agent.id === id);
      if (!manager.rename(id, cfg)) throw new Error('side window became removable during update');
    });
  }

  async function open({ entry, orderRefs, attempt: handed = null }) {
    const workspace = rosterStore.workspaces.find((item) => item.id === entry?.workspace);
    if (!workspace) return { ok: false, status: 404, error: 'unknown workspace' };
    const attempt = handed || (timing?.run({ target: entry?.id || null }) || null)?.current() || null;
    if (workspace.mouse) return { ok: false, status: 409, error: '锁定工作区不开副窗', code: 'locked_workspace' };
    const parentThread = entry.side?.parentThread;
    const branch = entry.side?.branch;
    if (typeof parentThread !== 'string' || !parentThread.trim()
        || typeof branch !== 'string' || !branch.trim()) {
      return { ok: false, status: 400, error: 'parentThread and branch must be non-empty strings' };
    }
    const existing = rosterStore.roster.find((agent) => isSideRow(agent)
      && agent.workspace === workspace.id && agent.side.branch === branch.trim());
    if (existing) {
      if (existing.side.collected === true) {
        const resumed = await resume({ id: existing.id, orderRefs });
        return resumed.ok ? { ok: true, status: 200, id: existing.id, resumed: true }
          : { ok: false, status: resumed.status, error: resumed.error };
      }
      return { ok: true, status: 200, id: existing.id, existing: true };
    }
    const threadTaken = rosterStore.roster.find((agent) => isSideRow(agent)
      && agent.workspace === workspace.id && agent.side.parentThread === parentThread.trim());
    if (threadTaken) {
      say(`拒开副窗：${workspace.id} 的主线 ${parentThread.trim()} 已有副窗 ${threadTaken.id.slice(0, 8)}（分支 ${threadTaken.side.branch}）`);
      return { ok: false, status: 409, error: '这条主线已经有副窗了', code: 'thread_taken', existingId: threadTaken.id };
    }
    const limit = sideLimitFor(workspace);
    if (capacityTaken(rosterStore.roster, resuming.keys(), sideCfgOf, workspace.id) >= limit) {
      say(`副窗满了：${workspace.id} 已到上限 ${limit}（${branch}）`);
      return { ok: false, status: 409, error: `这个工作区的副窗满了（${limit}）`, code: 'side_limit' };
    }
    const next = entry;
    const nextRoster = [...rosterStore.roster, next];
    const { errors } = validateAgents(nextRoster, rosterStore.workspaces);
    if (errors.length) return { ok: false, status: 400, error: 'agent roster is invalid', details: errors };
    try {
      rosterStore.commitRoster(nextRoster, rosterStore.workspaces, (agents) => {
        if (!manager.add(agents.find((agent) => agent.id === next.id))) {
          throw new Error('generated window id is already registered');
        }
      });
    } catch (error) {
      return { ok: false, status: 500, error: `agent roster update failed: ${error.message}` };
    }
    say(`开副窗 ${next.displayName}（${next.id.slice(0, 8)}，${workspace.id}，分支 ${branch.trim()}）`);
    const parent = rawOf(rosterStore.roster, next.side.parent) || { id: workspace.id };
    const briefingStep = attempt?.station('briefing');
    const ctx = await briefingContext(threads, {
      parent: { ...parent, displayName: mouseNameOf(workspace), homeIdentity: workspace.homeIdentity },
      branchThread: branch.trim(), parentThread: parentThread.trim(), sideName: next.displayName,
      homeKind: homeBridge?.config?.kind ?? null,
      groupReplyHint: homeBridge?.config?.replyHints?.group,
    }, attempt);
    briefingStep?.({});
    const holderStep = attempt?.station('holder');
    await writeHolder(branch.trim(), next.displayName, holderStep ? (info) => holderStep(info) : null);
    armIdle(next.id);
    attempt?.settle({ type: 'window', id: next.id });
    sendFirst(next.id, briefing.openingMessage(ctx), orderRefs, parentThread.trim(), attempt);
    return { ok: true, status: 201, id: next.id, displayName: next.displayName };
  }

  function sendFirst(id, message, orderRefs, threadName = null, attempt = null) {
    manager.sendBackgroundMessage(id, message,
      { showReply: true, caller: 'side-window', orderRefs: orderRefs || [],
        ...(threadName ? { threadName } : {}),
        onStart: () => attempt?.started() })
      .catch((error) => say(`副窗 ${id.slice(0, 8)} 第一句没送到：${error.message}`));
  }

  // ---- idle + collect ----
  function armIdle(id) {
    disarmIdle(id);
    const cfg = manager.get(id);
    const workspace = rosterStore.workspaces.find((item) => item.id === cfg?.workspace);
    const idleMs = Number.isSafeInteger(workspace?.sideIdleMs) ? workspace.sideIdleMs : SIDE_IDLE_MS;
    idleTimers.set(id, setTimer(() => {
      if (manager.runtime(id)?.humanReviewHeld()) return armIdle(id);
      collect(id).catch((e) => say(`收 ${id.slice(0, 8)} 失败：${e.message}`));
    }, idleMs));
  }

  function disarmIdle(id) {
    const timer = idleTimers.get(id);
    if (timer) { clearTimer(timer); idleTimers.delete(id); }
  }

  // Idle is the runtime's idle (agent-runtime._setState): state 'idle' with
  // nothing held behind it — no tasks, wakes, follow-ups, or running job — and
  // no home-bridge delivery waiting for it. The home bridge holds messages
  // outside the runtime until the window is free, so a collect cannot see them
  // and the delivery would pull the window straight back; jobs already in the
  // runtime queue run ahead of the collect note. A stopped window is already
  // down, which is idler than idle — unless a delivery is waiting to wake it.
  function stopCollected(id, rt) {
    rt?.stop();
    try { manager.discardHandoffPrewrite(id, '副窗收起了'); }
    catch (error) { say(`收 ${id.slice(0, 8)}：作废交接预写失败（${error.message}），照收`); }
  }

  function isIdleNow(id) {
    const rt = manager.runtime(id);
    if (!rt) return false;
    if (homeBridge?.delivery?.hasPending?.(id)) return false;
    if (rt.state === 'stopped' && !rt.proc) return true;
    return rt.state === 'idle' && !rt.currentJob
      && !(rt.backgroundTaskCount() > 0)
      && !rt._backgroundWakePending && !rt._backgroundTurn
      && !(rt._claudeFollowupsPending || []).length;
  }

  function onState({ agent, state }) {
    const cfg = sideCfgOf(agent);
    if (!cfg || cfg.side.collected === true) return;
    if (state === 'idle' && isIdleNow(agent)) armIdle(agent);
    else disarmIdle(agent);
  }

  // "One third of the wash line": tokens against autoWash.limit (or
  // contextLimit when the wash rule is off); compactions count directly.
  function pastWashThird(cfg, status) {
    const wash = cfg.autoWash;
    if (wash?.enabled === true && wash.by === 'compactions') {
      return (status.compactions || 0) >= Math.max(1, Math.ceil(wash.limit / 3));
    }
    const limit = wash?.enabled === true && wash.by === 'tokens' ? wash.limit : cfg.contextLimit;
    const tokens = status.context?.tokens;
    return Number.isFinite(tokens) && limit > 0 && tokens >= limit / 3;
  }

  // A collect already running owns the clock; any other call retires it,
  // including one for a side that is already collected or gone.
  // [cfg] goes ahead; [null, reply] says why not.
  function collectTarget(id) {
    if (collecting.has(id)) return [null, COLLECT_REPLY.collecting];
    disarmIdle(id);
    const cfg = sideCfgOf(id);
    if (!cfg) return [null, COLLECT_REPLY.unknown];
    return cfg.side.collected === true ? [null, COLLECT_REPLY.already] : [cfg];
  }

  // Not collected this time: the idle hour starts over, and the reply says why.
  function stayAwake(id, why) {
    armIdle(id);
    return { ...COLLECT_REPLY.deferred, error: `${why}，这回没收，闲下来重新计时` };
  }

  async function collect(id) {
    const [cfg, refused] = collectTarget(id);
    if (!cfg) return refused;
    // The timer fired once; if the window is not actually idle the clock starts
    // over — the idle definition is the runtime's, checked here too.
    if (!isIdleNow(id) || midSessionChange(manager.runtime(id))) return stayAwake(id, '窗口不空闲');
    collecting.add(id);
    try {
      // Tell the rotate greeting first: its lock would hold "note the next
      // step" behind a greeting that can never deliver.
      manager.emit('side:collect', { agent: id, phase: 'start' });
      const rt = manager.runtime(id);
      const expectHandoff = pastWashThird(cfg, rt ? rt.status() : {});
      const collectAt = now();
      const handoffPath = path.join(washDirectories(cfg.workDir, id).handoff,
        `${new Date(collectAt).toISOString().replaceAll(':', '-').replaceAll('.', '-')}.md`);
      // A failed order read still collects — the message just tells the
      // window to look for itself.
      const sameMouse = buildIdentity(manager.list(), rosterStore.workspaces).sameMouse;
      const assignees = briefing.collectAssignees(cfg);
      const orders = await threads.threadOrders(cfg.side.parentThread).catch(() => null);
      const noted = await withTimeout(
        manager.sendBackgroundMessage(id, briefing.collectMessage({
          sideName: cfg.displayName, branch: cfg.side.branch, handoff: expectHandoff, handoffPath,
          parentThread: cfg.side.parentThread, orders, assignees, sameMouse,
        }), { showReply: false, caller: 'side-window' }).then(() => 'done', () => 'failed'),
        collectTimeoutMs,
      );
      // An order that appeared on the thread while the side wrote its note is
      // work it still has to follow, whatever its status. Judged only between
      // two good reads: a failed read never holds a collect back.
      const after = orders ? await threads.threadOrders(cfg.side.parentThread).catch(() => null) : null;
      const known = new Set((orders || []).map((order) => order.id));
      const added = (after || []).filter((order) => !known.has(order.id));
      // Stop only a window that is idle right now, by the same definition the
      // collect opened with: the note may have timed out still running, the
      // next queued job may have started right behind it, or the home bridge
      // may hold a message for it. The note's outcome only shapes the log line.
      // Nothing may await between this check and the stop. Staying awake starts
      // the clock over, as above.
      const keep = added.length ? `收窗途中线上多了单（${added.map((order) => order.id).join('、')}）`
        : isIdleNow(id) && !midSessionChange(rt) ? null
          : homeBridge?.delivery?.hasPending?.(id) ? '记「下一步」途中有消息排着要递给它'
            : midSessionChange(rt) ? '记「下一步」途中它开始换会话了'
              : noted === 'timeout' ? '等它记「下一步」超时，窗口还在跑'
                : '窗口还在忙（在跑别的、有后台活或在重起）';
      if (keep) {
        say(`收 ${id.slice(0, 8)}：${keep}，这次不收`);
        return stayAwake(id, keep);
      }
      if (noted !== 'done') say(`收 ${id.slice(0, 8)}：等它记「下一步」${noted}，照收`);
      stopCollected(id, rt);
      const written = expectHandoff
        && washSession.readLatestHandoff(fs, washDirectories, cfg.workDir, id, collectAt) !== null;
      // Same header policy as the main window's wash; a failed stamp never blocks the collect.
      if (written && washProfileFor(cfg).handoffHeader) stampHandoffHeader(fs, handoffPath, rt, collectAt, say);

      if (expectHandoff && !written) say(`收 ${id.slice(0, 8)}：叫它写交接但没有落成文件，下次接回原会话`);
      commitSide(id, (agent) => ({
        ...agent,
        side: { ...agent.side, collected: true, collectedAt: collectedTimes.stamp(rosterStore.roster, now()),
          resume: written ? 'fresh' : 'session' },
      }));
      // Two mice may hold the same discussing thread: clear the holder only
      // when it is still this window's. A failed read keeps the row as-is.
      const held = await getThread(cfg.side.branch).catch(() => undefined);
      // The home store answers null for an unrecognizable reply — treat it
      // like a failed read; only a local null means the thread is truly gone.
      if (held === undefined || (homeBridge && held === null)) say(`收 ${id.slice(0, 8)}：读 holder 失败，线上的标记保持原样`);
      else if (!held || held.holder === cfg.displayName) await writeHolder(cfg.side.branch, '');
      say(`收副窗 ${cfg.displayName}（${id.slice(0, 8)}）· ${written ? '写了交接，下次开新会话' : '下次接回原会话'}`);
      // A seat freed in this workspace — whoever queues on capacity drains.
      try { onCollect?.(id, cfg.workspace); }
      catch (error) { say(`收后通知排队层失败（${id.slice(0, 8)}，${error.message}）`); }
      return COLLECT_REPLY.collected;
    } finally {
      collecting.delete(id);
      manager.emit('side:collect', { agent: id, phase: 'end' });
    }
  }

  function sideRow(agent) {
    return {
      id: agent.id, displayName: agent.displayName, workspace: agent.workspace,
      mouseName: mouseNameOf(rosterStore.workspaces.find((item) => item.id === agent.workspace)),
      side: agent.side, brain: windowBrain(manager.get(agent.id)), effort: manager.get(agent.id).effort || null,
    };
  }

  function list() {
    return rosterStore.roster.filter(isSideRow).map(sideRow);
  }

  function pick(query) {
    return pickSides(rosterStore.roster, query, isSideRow).map(sideRow);
  }

  function collectedSides(workspace, page) {
    collectedTimes.see(rosterStore.roster);
    const result = collectedPage(rosterStore.roster, workspace, page, isSideRow);
    return { sides: result.agents.map(sideRow), nextCursor: result.nextCursor };
  }

  function workspaceState(id) {
    const workspace = rosterStore.workspaces.find((item) => item.id === id);
    if (!workspace || workspace.mouse) return null;
    return { workspace: id, limit: sideLimitFor(workspace),
      awake: capacityTaken(rosterStore.roster, resuming.keys(), sideCfgOf, id),
      collectedCount: collectedCount(rosterStore.roster, id, isSideRow) };
  }

  function workspaceStates() {
    return rosterStore.workspaces.filter((item) => !item.mouse).map((item) => workspaceState(item.id));
  }

  function setLimit(id, limit) {
    const workspace = rosterStore.workspaces.find((item) => item.id === id);
    if (!workspace) return { ok: false, status: 404, error: 'unknown workspace' };
    if (workspace.mouse) return { ok: false, status: 409, error: '锁定工作区不开副窗', code: 'locked_workspace' };
    const workspaces = rosterStore.workspaces.map((item) => (
      item.id === id ? { ...item, sideLimit: limit } : item
    ));
    try { rosterStore.commitRoster(rosterStore.roster, workspaces, () => {}); }
    catch (error) { return { ok: false, status: 500, error: `agent roster update failed: ${error.message}` }; }
    return { ok: true, status: 200, ...workspaceState(id) };
  }

  function restore() {
    for (const raw of rosterStore.roster) {
      if (isSideRow(raw) && raw.side.collected !== true && isIdleNow(raw.id)) armIdle(raw.id);
    }
  }

  return {
    open, collect, resume, prepare, undo, list, pick, collectedSides, onState,
    isIdleNow, restore, workspaceState, workspaceStates, setLimit, threads,
  };
}

module.exports = {
  createSideWindows, sideDisplayName, homeIdFor, mainHomeIdentityFor, rederivedHomeIdentity, SIDE_IDLE_MS, briefingContext,
};
