'use strict';

const fs = require('fs');
const washDirectories = require('../../kit/core/wash-dirs/washDirectories');
const briefing = require('./side-briefing');
const { threadBuilding, threadArchived, mouseContext } = require('./side-threads');
const { sideLimitFor, capacityTaken } = require('./side-capacity');
const washSession = require('./session-wash');
const { mouseNameOf } = require('./identity');
const { bytesOf } = require('./side-timing');

const heldOpenings = new WeakMap();

function holdResumeOpening(side, opening) {
  if (!opening || side?.collected !== false) return null;
  const slot = { side, opening, claimed: false };
  heldOpenings.set(side, slot);
  return slot;
}

// 挂上的开场还挂在窗口上、没被哪句认领走（没在发、没发出去），就从窗口上收回来。
// 发出去的那一刻它就从窗口上摘了：认领放开以后 claimed 会复位，只看它会把发过的再交回一遍。
function takeBackResumeOpening(slot) {
  if (!slot || slot.claimed || heldOpenings.get(slot.side) !== slot) return null;
  heldOpenings.delete(slot.side);
  return slot.opening;
}

function claimResumeOpening(side) {
  const slot = heldOpenings.get(side);
  if (!slot || side.collected) return null;
  if (slot.claimed) return { busy: true };
  slot.claimed = true;
  return {
    opening: slot.opening,
    started: () => heldOpenings.delete(side),
    release: () => { slot.claimed = false; },
  };
}

function createSideResume({ manager, rosterStore, threads, homeBridge, sideCfgOf, collecting,
  commitSide, briefingContext, sendFirst, isIdleNow, armIdle, say, timing = null }) {
  const resuming = new Map();
  // 这一扇副窗一共收下过几条话（窗口收话那一处报上来，哪条路递的都算），以及每次
  // 接回开始时的数——收不收回看的是「这次接回以后窗口有没有收下过别的话」。
  const delivered = new Map();
  const markOf = new Map();

  // 叫回这扇窗的那一条自己带着 resumeTrigger：它失败才轮到收回，不能把它算成别人。
  function noteDelivery(id, opts) {
    if (opts?.resumeTrigger === true || !sideCfgOf(id)) return;
    delivered.set(id, (delivered.get(id) || 0) + 1);
  }
  const { getThread, writeHolder } = threads;

  async function resume({ id, orderRefs, threadRow = undefined, attempt: handed = null, beforeResume }) {
    const attempt = handed || (timing?.run({ target: id }) || null)?.current() || null;
    const prepared = await prepare({ id, orderRefs, threadRow, attempt, waking: false, beforeResume });
    if (!prepared.ok) {
      attempt?.settle({ type: 'fail', id });
      return prepared;
    }
    const { opening, ...rest } = prepared;
    // Waiters that joined this attempt get its opening words but must not send
    // them again; only the attempt that ran the resume sends.
    if (opening && !prepared.existing) sendFirst(id, opening, orderRefs, prepared.thread, attempt);
    return { ...rest, resumed: true };
  }

  async function prepare({ id, orderRefs, threadRow = undefined, attempt: handed = null, holdOpening, callerLeft, cancelled, waking = true, beforeResume }) {
    const cfg = sideCfgOf(id);
    if (!cfg) return { ok: false, status: 404, error: 'not a side window' };
    if (collecting.has(id)) return { ok: false, status: 409, error: 'collecting', code: 'collect_in_flight' };
    const attempt = handed || (timing?.run({ target: id }) || null)?.current() || null;
    if (resuming.has(id)) {
      const result = await resuming.get(id);
      // 跟着这次接回一起等的那一跳不再拿开场：开场只由真跑接回的那一次拼出去。
      // 它这一趟是「接上了别人正在跑的那一趟」，点里写明。
      attempt?.settle({ type: result.ok ? 'window' : 'fail', id, joined: true });
      // 被挡下的那一次没跑接回：两个等的人拿到一模一样的结果。
      if (!result.ok) return { ...result, ranResume: false };
      const { opening: _opening, ...rest } = result;
      return { ...rest, existing: true, resuming: true, ranResume: false };
    }
    if (cfg.side.collected !== true) return { ok: true, status: 200, id, existing: true, ranResume: false };
    let resolve, reject;
    const work = new Promise((done, fail) => { resolve = done; reject = fail; });
    resuming.set(id, work);
    markOf.set(id, delivered.get(id) || 0);
    const start = () => perform(sideCfgOf(id), orderRefs, { attempt, threadRow, holdOpening, callerLeft, cancelled, waking });
    (beforeResume ? Promise.resolve().then(beforeResume).then(start) : start()).then(resolve, reject);
    try {
      const result = await work;
      // 被挡下的那一次（副窗满了之类）没真跑接回：不标 ranResume，调用方也就不收回。
      return { ...result, ranResume: result?.ok !== false };
    }
    finally { resuming.delete(id); }
  }

  function prepareFreshOpening(cfg, ctx, attempt) {
    const handoffStep = attempt?.station('handoff_read');
    const session = attempt?.station('new_session');
    const rt = manager.runtime(cfg.id);
    if (rt) {
      const token = rt.beginSessionChange();
      if (token) {
        try { rt.newSession(token); } finally { rt.endSessionChange(token); }
      }
    }
    session?.({});
    const handoffText = washSession.readLatestHandoff(fs, washDirectories, cfg.workDir, cfg.id, 0);
    handoffStep?.({ bytes: bytesOf(handoffText) });
    return {
      opening: [handoffText ? `${handoffText}\n\n— 以上是上一份交接 —\n` : '',
        briefing.openingMessage(ctx)].filter(Boolean).join('\n'),
      detail: handoffText ? '新会话读交接' : '新会话（交接没读到）',
    };
  }

  function prepareSessionOpening(cfg, ctx, orderRefs, branch, grew) {
    if (orderRefs?.length) manager.prepareOrderResume(cfg.id);
    for (const orderId of orderRefs || []) manager.recordOrder(cfg.id, orderId);
    return {
      opening: [grew ? `这条线升格了，你现在拿着分支「${branch}」。` : null,
        briefing.resumeOrdersMessage(ctx)].filter(Boolean).join('\n'),
      detail: '原会话',
    };
  }

  // 名册已经落成醒着，新来的话从这一刻起直接进窗口：开场要赶在这次接回的任何一个 await 之前进队。
  function sendFreshOpening(cfg, ctx, orderRefs, attempt, waking) {
    const fresh = prepareFreshOpening(cfg, ctx, attempt);
    const { id } = cfg;
    try {
      manager.sendBackgroundMessage(id, `${fresh.opening}\n${briefing.freshTurnNote(waking)}`, {
        showReply: true, caller: 'side-window', orderRefs: orderRefs || [], resumeTrigger: true,
        ...(cfg.side.parentThread ? { threadName: cfg.side.parentThread } : {}),
        onStart: () => attempt?.started(),
        freshness: () => (sideCfgOf(id)?.side?.collected === true
          ? { skip: true, reason: 'side window collected' } : null),
      }).catch((error) => say(`副窗 ${id.slice(0, 8)} 接回开场没送到：${error.message}`));
    } catch (error) {
      say(`副窗 ${id.slice(0, 8)} 接回开场进不了队（${error.message}），和叫醒它的那条拼成一轮`);
      return fresh;
    }
    return { ...fresh, opening: null };
  }

  async function finishResume(cfg, orderRefs, { branch, grew, ctx, held, callerLeft, attempt, readMeter, waking }) {
    const fresh = cfg.side.resume === 'fresh' ? sendFreshOpening(cfg, ctx, orderRefs, attempt, waking) : null;
    if (grew && !held) await writeHolder(cfg.side.parentThread, '');
    const { opening, detail } = fresh || prepareSessionOpening(cfg, ctx, orderRefs, branch, grew);
    const slot = held ? holdResumeOpening(sideCfgOf(cfg.id)?.side, opening) : null;
    if (held && grew) await writeHolder(cfg.side.parentThread, '');
    await writeHolder(branch, cfg.displayName, readMeter('holder'));
    say(`接回副窗 ${cfg.displayName}（${cfg.id.slice(0, 8)}）· ${detail}`);
    if (!held) return opening;
    // 叫它的那一处还在等：开场交回给它，跟着它那句一起走（家桥递的会跟着待递落盘）。
    // 这一句和交回之间只隔着 promise 的回调，到点的计时器插不进来。
    if (callerLeft && !callerLeft()) return slot ? takeBackResumeOpening(slot) : opening;
    return null;
  }

  async function perform(cfg, orderRefs, { attempt = null, threadRow = undefined, holdOpening, callerLeft, cancelled, waking } = {}) {
    const id = cfg.id;
    const workspace = rosterStore.workspaces.find((item) => item.id === cfg.workspace);
    const limit = sideLimitFor(workspace);
    // 读家那几下每一下报一声（口子、字节、成没成）；本机库那一路不报。
    const readMeter = (name) => {
      const end = attempt?.station(name);
      return end ? (info) => end(info) : null;
    };
    // The reservation counts itself once: awake ∪ resuming, per workspace.
    const capacity = attempt?.station('capacity');
    if (capacityTaken(rosterStore.roster, resuming.keys(), sideCfgOf, cfg.workspace) > limit) {
      say(`副窗接回被上限挡住：${cfg.workspace} 已到 ${limit}`);
      capacity?.({ ok: false });
      attempt?.settle({ type: 'fail', id });
      return { ok: false, status: 409, error: `这个工作区的副窗满了（${limit}）`, code: 'side_limit' };
    }
    capacity?.({ ok: true });
    const parent = manager.get(cfg.side.parent) || {};
    // A side opened while the main thread was still discussing holds the
    // thread itself; the branch grows only at this resume boundary, only
    // while the thread is building and unarchived. A failed attempt leaves
    // the side on the thread and the next resume tries again.
    let branch = cfg.side.branch;
    let grew = false;
    // 开窗那一层刚读过的同一行主线，不再读第二遍：读过的传进来，没传才读。
    let parentRow = threadRow;
    if (branch === cfg.side.parentThread) {
      const grow = attempt?.station('branch_grow');
      if (parentRow === undefined) {
        try { parentRow = await getThread(cfg.side.parentThread, readMeter('main_read')); } catch { parentRow = undefined; }
      }
      if (parentRow === undefined) {
        grow?.({ ok: false });
        say(`副窗 ${cfg.displayName}（${id.slice(0, 8)}）接回：读主线失败，这次还拿着线，下次接回再试`);
      } else if (parentRow && threadBuilding(parentRow) && !threadArchived(parentRow)) {
        try {
          const owner = mouseContext(workspace || { id: cfg.workspace }, homeBridge);
          const found = await threads.branchFor(owner, cfg.side.parentThread, readMeter('branch_lookup'));
          branch = (found && (found.name || found.thread))
            || await threads.openBranch(owner, cfg.side.parentThread, parentRow?.project || '');
          grew = true;
          grow?.({ grew: true });
        } catch (error) {
          grow?.({ ok: false });
          say(`副窗 ${cfg.displayName}（${id.slice(0, 8)}）接回长分支失败（${error.message}），这次还拿着线，下次接回再试`);
        }
      } else grow?.({ grew: false });
    }
    const briefingStep = attempt?.station('briefing');
    const ctx = await briefingContext(threads, {
      parent: { ...parent, id: cfg.side.parent || cfg.workspace,
        displayName: mouseNameOf(workspace), homeIdentity: workspace?.homeIdentity },
      branchThread: branch, parentThread: cfg.side.parentThread, sideName: cfg.displayName,
      homeKind: homeBridge?.config?.kind ?? null,
      groupReplyHint: homeBridge?.config?.replyHints?.group,
    }, attempt, parentRow);
    briefingStep?.({});
    if (cancelled?.()) {
      attempt?.settle({ type: 'fail', id });
      return { ok: false, status: 408, code: 'cancelled' };
    }
    const held = holdOpening?.() === true;

    // The grown branch lands only through commitSide: commitRoster writes
    // disk first and manager.rename updates the live copy, so a failed
    // commit cannot split memory and roster into two states.
    // 名册落盘这一下（含 manager.rename）都在这一站里：先起站再动它。
    const commit = attempt?.station('commit_side');
    commitSide(id, (agent) => ({ ...agent, side: { ...agent.side, branch, collected: false } }));
    commit?.({});
    const opening = await finishResume(cfg, orderRefs, { branch, grew, ctx, held, callerLeft, attempt, readMeter, waking });
    if (isIdleNow(id)) armIdle(id);
    attempt?.settle({ type: 'window', id });
    return { ok: true, status: 200, id, opening, thread: cfg.side.parentThread, mode: cfg.side.resume };
  }

  // The resume was prepared but its turn never went out (queue or start
  // failure): the side goes back to collected and keeps no holder, so the
  // next attempt starts from the same place. A fresh session already began
  // and cannot be rolled back.
  function undo(id) {
    const cfg = sideCfgOf(id);
    if (!cfg || !cfg.side) return false;
    // 这次接回以后窗口收下过别的话：那一条正在用这扇窗，不收回去。只认窗口真收下的
    // （noteDelivery 那一个数），一起等接回、还没进窗口或被拒的都不算。
    const deliveredSince = (delivered.get(id) || 0) - (markOf.get(id) || 0);
    if (deliveredSince > 0) {
      say(`副窗 ${id.slice(0, 8)} 接回没发出去，但这扇窗已经收下了别的消息，不收回`);
      return false;
    }
    markOf.delete(id);
    commitSide(id, (agent) => ({ ...agent, side: { ...agent.side, collected: true } }));
    const branch = cfg.side.branch || cfg.side.parentThread;
    Promise.resolve(writeHolder(branch, ''))
      .catch((error) => say(`副窗 ${id.slice(0, 8)} 接回没发出去，holder 清空失败：${error.message}`));
    return true;
  }

  return { resume, prepare, undo, resuming, noteDelivery };
}

module.exports = { createSideResume, claimResumeOpening };