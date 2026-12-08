'use strict';

// side-collect-on-merge.js — both sides of a side window's collect lifecycle:
// an order landing starts the dispatcher's wrapup and collects other idle
// sides (order-card/state listeners below); finishing reports to the main
// window (createSideCollectReport, wired at the bottom).

const { closeKind, orderLanded } = require('./thread-metadata');
const { isCancelClose, dispatcherOf } = require('./order-state-machine');
const { mergedText, dispatcherMainWindow } = require('./dispatcher-notify');
const { createOwnerWake } = require('./order-hold');
const { createSideCollectReport } = require('./side-collect-report');
const { createSideSeatReclaim } = require('./side-seat-reclaim');
const { withOpening } = require('./resume-round');

function landedStatus(status, homeOrder) {
  return status === 'closed' || status === 'pending_restart' || (homeOrder && status === 'accepted');
}

function landedCard(card, homeOrder) {
  return card && landedStatus(card.to_status, homeOrder) && !landedStatus(card.from_status, homeOrder);
}

// Two log categories on purpose: report lines log like the collect itself
// (kind 'side-window'), merge-trigger lines log like the dispatch path (say).
function createSideCollectOnMerge({ manager, sides, openings, say = (text) => process.stderr.write(`${text}\n`),
  mainAgent, rosterStore, identity, logbook, queue }) {
  if (!queue) throw new Error('createSideCollectOnMerge: queue is required (the seat reclaim needs it)');
  for (const [name, value] of Object.entries({ mainAgent, rosterStore, identity })) {
    if (!value) throw new Error(`createSideCollectOnMerge: ${name} is required (the collect report needs it)`);
  }
  const reportSay = (text) => logbook?.append({ level: 'info', kind: 'side-window', text }, { mirror: false });
  const homeOrder = Boolean(sides.threads.homeBridge);
  const allLanded = (orders) => orders.length > 0 && orders.every((order) => landedStatus(order.status, homeOrder));
  const pending = new Map();
  const wakeOwner = createOwnerWake(identity);

  function sideById(id) {
    return sides.list().find((side) => side.id === id) || null;
  }

  function mark(side) {
    pending.set(side.id, side.side);
  }

  function currentSide(id, token) {
    const side = sideById(id);
    if (!side || side.side !== token || side.side.collected === true) return null;
    return side;
  }

  async function collectIfReady(side) {
    let orders;
    try {
      orders = await sides.threads.threadOrders(side.side.parentThread);
    } catch (error) {
      say(`合单收副窗：读线「${side.side.parentThread}」失败（${error.message}），不收`);
      return;
    }
    const current = currentSide(side.id, side.side);
    if (!current || !allLanded(orders)) return;
    if (!sides.isIdleNow(side.id)) {
      mark(current);
      return;
    }
    await sides.collect(side.id);
    const after = currentSide(side.id, side.side);
    if (after) mark(after);
  }

  async function dispatcherTarget(order, thread, actor) {
    let dispatcher = dispatcherOf(order);
    if (!dispatcher) {
      try {
        dispatcher = (await sides.threads.getThread(thread))?.owner;
      } catch (error) {
        say(`合单收副窗：${order.id} 读线主人失败（${error.message}），派单方认不出，不递`);
        return null;
      }
    }
    const main = dispatcherMainWindow(manager.get(identity.normalizeAgentId(dispatcher)), identity, manager);
    if (!main) {
      say(`合单收副窗：${order.id} 派单方「${dispatcher || '没写'}」认不出，不递`);
      return null;
    }
    return identity.sameMouse(main.id, actor) ? null : main;
  }

  async function notifyDispatcher(order, thread, dispatcher, side, actor) {
    if (!side && !dispatcherOf(order)) {
      say(`合单收副窗：${order.id} 没有派单记录，线主人在「${thread}」没有副窗，不递`);
      return null;
    }
    if (sides.threads.homeBridge?.config.kind === 'mousecrew') {
      if (side && side.side.collected !== true) mark(side);
      return null;
    }
    const workspaceId = dispatcher.workspace;
    let id = side?.id;
    let notice = mergedText(order);
    if (side?.side.collected === true) {
      let opened;
      try {
        // 合单通知那句自己带着走接回：开场和通知拼成同一轮。
        opened = await openings.open({ workspaceId, topic: thread, withMessage: true });
      } catch (error) {
        opened = { error: error.message };
      }
      if (opened.ok && opened.id && !opened.queued) {
        id = opened.id;
        notice = withOpening(opened.opening, notice);
      } else {
        say(`合单收副窗：${order.id} 接回 ${side.id} ${opened.queued ? '排队' : `失败（${opened.error || '没接回'}）`}，改送主窗`);
        id = null;
      }
    }
    if (!side || !id) {
      if (!side && sides.threads.homeBridge) return null;
      if (!sides.threads.homeBridge) {
        wakeOwner(dispatcher.id, mergedText(order), '工单进展', actor, {
          caller: 'order:dispatcher-notify', logLabel: '派单人通知', orderId: order.id,
        });
        return null;
      }
      id = openings.fallbackWindow(workspaceId);
      if (!id) {
        say(`合单收副窗：${order.id} 派单方工作区「${workspaceId}」没有主窗，不递`);
        return null;
      }
    }
    const current = sideById(id);
    if (current && current.side.collected !== true) mark(current);
    // Enqueue now; waiting for the turn would let its final idle edge collect
    // the side before this order-card handler decides which side to skip.
    manager.sendBackgroundMessage(id, notice, { showReply: true, caller: 'order:dispatcher-notify' })
      .catch(error => say(`合单收副窗：${order.id} 递给 ${id} 失败（${error.message}）`));
  }

  async function onOrderCard(card) {
    if (!landedCard(card, homeOrder)) return;
    let order;
    try {
      order = await sides.threads.orderRow(card.order_id);
    } catch (error) {
      say(`合单收副窗：读单 ${card.order_id} 失败（${error.message}），不收`);
      return;
    }
    if (typeof order.status !== 'string'
        || (order.status === 'closed' && closeKind(order, isCancelClose) === 'closed_unknown')) {
      say(`合单收副窗：读单 ${card.order_id} 回话读不懂，不收`);
      return;
    }
    if (!orderLanded(order, isCancelClose, homeOrder)) return;
    const thread = typeof order.thread === 'string' ? order.thread.trim() : '';
    if (!thread) return;
    const dispatcher = await dispatcherTarget(order, thread, card.actor);
    const workspaceId = dispatcher?.workspace;
    const dispatcherSide = workspaceId && sides.list().find(side => side.workspace === workspaceId && side.side.parentThread === thread);
    const collections = dispatcher ? [notifyDispatcher(order, thread, dispatcher, dispatcherSide, card.actor).catch(error => {
      say(`合单收副窗：${order.id} 递派单方失败（${error.message}）`);
    })] : [];
    for (const side of sides.list()) {
      if (side.id === dispatcherSide?.id || side.side.collected === true || side.side.parentThread !== thread) continue;
      if (!sides.isIdleNow(side.id)) mark(side);
      else collections.push(collectIfReady(side).catch((error) => {
        say(`合单收副窗：处理窗口 ${side.id} 失败（${error.message}）`);
      }));
    }
    await Promise.all(collections);
  }

  async function onState({ agent, state }) {
    const token = pending.get(agent);
    if (!token) return;
    const side = currentSide(agent, token);
    if (!side) {
      pending.delete(agent);
      return;
    }
    if (state !== 'idle' || !sides.isIdleNow(agent)) return;
    pending.delete(agent);
    await collectIfReady(side);
  }

  manager.on('order-card', (card) => {
    onOrderCard(card).catch((error) => say(`合单收副窗：处理 ${card?.order_id || 'unknown'} 失败（${error.message}）`));
  });
  manager.on('state', (event) => {
    onState(event).catch((error) => say(`合单收副窗：处理窗口 ${event?.agent || 'unknown'} 失败（${error.message}）`));
  });

  // The second collect listener lives here too: wrapup finishes → collect;
  // collect lands → report to the main window (its own log category, same
  // kind the collect itself writes).
  createSideCollectReport({ manager, threads: sides.threads, mainAgent, rosterStore, identity, say: reportSay });
  createSideSeatReclaim({ manager, sides, queue, say,
    lineLanded: async (thread) => allLanded(await sides.threads.threadOrders(thread)) });
}

module.exports = { createSideCollectOnMerge };
