'use strict';

const { dispatcherOf } = require('./order-state-machine');
const { readHeader } = require('./delivery-header');
const { rolesOf } = require('./order-roles');

const LIGHT_OR_MEDIUM_TIERS = new Set(['轻', '中']);

function lightOrMediumTier(comment) {
  try {
    const tier = readHeader(comment).cells.find(cell => cell.name === '档');
    return tier && LIGHT_OR_MEDIUM_TIERS.has(tier.value) ? tier.value : null;
  } catch {
    return null;
  }
}

function entriesOf(order) {
  try {
    const entries = JSON.parse(order?.timeline || '[]');
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function firstLine(value, fallback = '没写') {
  return String(value || '').split(/\r?\n/, 1)[0].trim().slice(0, 120) || fallback;
}

function shortTitle(order) {
  return firstLine(order?.title, '没写标题').slice(0, 40);
}

function mergedText(order) {
  const candidate = String(order.commit_hash || '').trim().slice(0, 9);
  const candidateText = candidate ? `，候选 ${candidate}` : '';
  const restartText = order.status === 'pending_restart'
    ? '要重启才生效；做完重启用 order_restart_done 收这张。'
    : '';
  return `你派的 ${order.id}（${order.title}）合了${candidateText}。下一步：拉最新主干；依赖变了先装；跑全量并读汇总行，再读改动；用 thread_log 在主线记一笔；${restartText}手上还有下一张就可以派了。`;
}

function mergeWrapupText(order) {
  return mergedText(order).replace(/^你派的 /, '');
}

function mainWindowsOf(roster, workspaceId) {
  const rows = typeof roster.list === 'function' ? roster.list() : roster.workspaceWindows(workspaceId);
  return rows.filter(window => window.workspace === workspaceId && !window.side);
}

function dispatcherMainWindow(agent, identity, roster) {
  if (!agent) return null;
  if (!agent.side) return agent;
  const mains = mainWindowsOf(roster, agent.workspace);
  const live = mains.length > 1
    ? roster.activeCompanionWindow?.(mains) || roster.mainWindow?.(agent.workspace) : null;
  if (live) return live;
  const parent = roster.get(agent.side.parent || identity.normalizeAgentId(agent.workspace));
  return parent && !parent.side ? parent : null;
}

function createDispatcherNotify({ identity, workspace, wakeOwner, sendNotice, say = (text) => process.stderr.write(`${text}\n`) }) {
  function dispatcher(order) {
    const raw = dispatcherOf(order);
    if (!raw) {
      say(`派单人通知：${order.id} 没有 draft→assigned 派单记录，不叫`);
      return null;
    }
    const id = identity.normalizeAgentId(raw);
    const agent = workspace.get(id) || workspace.workspaceWindows(null)
      .find(window => window.bridged && !window.side && identity.sameMouse(raw, window.id));
    if (!agent) {
      say(`派单人通知：${order.id} 的派单人「${raw}」认不出，不叫`);
      return null;
    }
    const main = dispatcherMainWindow(agent, identity, workspace);
    if (!main) {
      say(`派单人通知：${order.id} 的派单人「${raw}」所在工作区没有主窗，不叫`);
      return null;
    }
    return main.id;
  }

  function notify(recipient, text, actor, orderId) {
    wakeOwner(recipient, text, '工单进展', actor, {
      caller: 'order:dispatcher-notify', logLabel: '派单人通知', ...(orderId ? { orderId } : {}),
    });
  }

  function afterTransition({ before, order, actor, comment, isCancellation = false }) {
    try {
      const { reviewer, finisher } = rolesOf(order);
      const merged = before?.status === 'accepted'
        && (order.status === 'pending_restart' || order.status === 'closed') && !isCancellation;
      if (merged) {
        if (!order.thread && finisher && !identity.sameMouse(finisher, actor)) {
          sendNotice(order, finisher, mergeWrapupText(order), '合并完成，等你收尾', actor, null, {
            caller: 'order:dispatcher-notify', roleAction: '收尾', pushToPhone: false,
          });
        }
        return;
      }
      const recipient = dispatcher(order);
      if (!recipient) return;
      const entries = entriesOf(order);
      if (order.status === 'submitted') {
        const tier = reviewer && !identity.sameMouse(recipient, reviewer) ? lightOrMediumTier(comment) : null;
        if (tier) {
          say(`派单人通知：${order.id} 是${tier}档，由单上的验收人接审，不另叫派单人`);
          return;
        }
        if (identity.sameMouse(recipient, actor) || identity.sameMouse(recipient, reviewer)) return;
        const count = entries.filter(entry => entry?.status === 'submitted').length;
        const actorName = identity.displayNameOf(identity.normalizeAgentId(actor || 'unknown'));
        const countText = count > 1 ? `第 ${count} 次` : '第一次';
        const result = reviewer === 'user' ? '等用户验收'
          : reviewer && identity.workTargetOf(reviewer) ? `系统叫了 ${identity.displayNameOf(reviewer)} 验收`
            : '验收人不可用，请去改这张单的交付流程';
        notify(recipient, `你派的 ${order.id}（${order.title}）${countText}交审了：${actorName} 交的，${result}。下一步：不用接单；用 order_show 对着合同读交付说明和全部改动，测试改动也读；有洞用 order_comment 带 to 点名。`, actor, order.id);
        return;
      }
      if (order.status !== 'rejected' || identity.sameMouse(recipient, order.assignee)) return;
      const count = entries.filter(entry => entry?.status === 'rejected').length;
      if (count < 2) return;
      const actorName = identity.displayNameOf(identity.normalizeAgentId(actor || 'unknown'));
      notify(recipient, `你派的 ${order.id}（${order.title}）第 ${count} 次被退回了：${actorName} 退的。退回意见：${firstLine(comment, '没写退回意见')}。下一步：用 order_show 读这几次退回原文。以后若退回牵着合同，先用 order_pause 挂起再改，改完用 order_resume 放回；这次单已经是 rejected 挂不起来，就用 order_comment 带 to 当场写明合同修订并点名负责人。`, actor, order.id);
    } catch (error) {
      say(`派单人通知：${order?.id || '未知工单'} 的跃迁通知出错：${error.message}`);
    }
  }

  function backoffText(owner, orders, maxLength) {
    const ownerName = identity.displayNameOf(identity.normalizeAgentId(owner));
    const prefix = `催办已进入退避：${ownerName} 手上的`;
    const suffix = '；后续催办会放慢。';
    const items = orders.map(order => `${order.id}《${shortTitle(order)}》`);
    const full = `${prefix}${items.join('、')}${suffix}`;
    if (full.length <= maxLength) return full;
    const tail = `…等共 ${items.length} 张${suffix}`;
    const shown = [];
    for (const item of items) {
      const candidate = `${prefix}${[...shown, item].join('、')}、${tail}`;
      if (candidate.length > maxLength) break;
      shown.push(item);
    }
    return `${prefix}${shown.length ? `${shown.join('、')}、` : ''}${tail}`.slice(0, maxLength);
  }

  function onBackoff({ owner, orders, previousIntervalMs, baseIntervalMs }) {
    if (previousIntervalMs !== baseIntervalMs) return;
    try {
      const groups = new Map();
      for (const order of orders) {
        const recipient = dispatcher(order);
        if (!recipient || identity.sameMouse(recipient, owner)) continue;
        const group = groups.get(recipient) || [];
        group.push(order);
        groups.set(recipient, group);
      }
      for (const [recipient, group] of groups) {
        const mentionLength = String(identity.displayNameOf(recipient)).length + 2;
        notify(recipient, backoffText(owner, group, 600 - mentionLength), owner);
      }
    } catch (error) {
      say(`派单人通知：${owner || '未知负责人'} 的催办退避通知出错：${error.message}`);
    }
  }

  return { afterTransition, onBackoff };
}

module.exports = { createDispatcherNotify, mergedText, mergeWrapupText, dispatcherMainWindow };
