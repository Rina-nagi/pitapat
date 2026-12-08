'use strict';

const { reasonFor, reportFor } = require('./side-failure-text');

// 分窗失败以后：这一段话归谁、说给谁听、原话落到哪个窗口。
// 交付字节和磁盘上的待递行归 HomeDelivery；这里只管失败那一半。
function createSideFailureRoute({ rosterStore, reportGroup = async () => {},
  reportMain = async () => {}, say = () => {}, frontMain = () => null }) {
  function senderFor(workspaceId, sourceId) {
    const workspace = rosterStore.workspaces.find((item) => item.id === workspaceId);
    const source = rosterStore.roster.find((agent) => agent.id === sourceId);
    return workspace?.homeIdentity?.id || source?.workspaceIdentity?.id || source?.homeIdentity?.id || null;
  }

  function destinationFor(message, failure) {
    const thread = failure.destination || failure.thread;
    const orderId = message?.record?.message?.orderRef?.id;
    if (orderId) return thread ? `工单 ${orderId} 那条线「${thread}」` : `工单 ${orderId} 那条线`;
    if (thread) return `副窗「${thread}」`;
    const source = rosterStore.roster.find((agent) => agent.id === failure.sourceId);
    const sideName = source?.side?.branch || source?.side?.parentThread || source?.displayName;
    return sideName ? `副窗「${sideName}」` : '目标副窗';
  }

  async function safely(label, action) {
    try { await action(); }
    catch (error) { say(`${label}失败（${error?.name || 'Error'}）`); }
  }

  function reportFailure(message, failure, eventName = '消息送不进去') {
    const workspace = rosterStore.workspaces.find((item) => item.id === failure.workspace);
    const mouse = workspace?.displayName || failure.workspace || '未知工作区';
    const destination = destinationFor(message, failure);
    const sender = message?.record?.message?.sender || senderFor(failure.workspace, failure.sourceId);
    const source = rosterStore.roster.find((agent) => agent.id === failure.sourceId) || null;
    const thread = failure.destination || failure.thread || message?.record?.message?.orderRef?.id || '未识别目标';
    const report = reportFor({ message, failure, mouse, destination });
    void safely('叫醒主 agent', () => reportMain(failure.sourceId || null, sender, report, {
      eventName,
      ...(!source ? { userWindowId: null, userWindowName: `${mouse} · ${thread}` } : {}),
    }));
  }

  async function failMessage(message, failure) {
    const enqueue = message?.enqueue;
    const main = frontMain(failure.workspace);
    const destination = destinationFor(message, failure);
    const reason = reasonFor(failure);
    const attempts = failure.attempts || 1;
    const detail = { destination, reason, attempts };
    const mouse = rosterStore.workspaces.find((item) => item.id === failure.workspace)?.displayName
      || failure.workspace;
    const sender = senderFor(failure.workspace, failure.sourceId);
    if (!message?.homeDelivery) {
      const rerouted = main && enqueue ? enqueue(main.id, detail) : null;
      const reachedMain = Boolean(main) && (!enqueue || (rerouted !== false && rerouted != null));
      const where = reachedMain
        ? `原话现在进主窗「${main.displayName || main.id}」（工作区当前主窗）`
        : '找不到窗口；原话没送进任何窗口';
      say(`分窗失败（${mouse} → ${destination}，${reason}，试了 ${attempts} 次）——${where}`);
      if (reachedMain) return { id: main.id };
      if (message?.reportOrderFailure) await safely('工单分窗失败报告', () => message.reportOrderFailure({
        orderId: message.record?.message?.orderRef?.id,
        workspace: failure.workspace,
        thread: failure.destination,
        reason: failure.error?.message || reason,
      }));
      message?.reportFailure?.({ ...failure, attempts });
      return { id: null, failure: { ...failure, attempts } };
    }
    const rerouted = main ? enqueue(main.id, detail) : null;
    const reachedMain = rerouted !== false && rerouted != null;
    const where = reachedMain
      ? `话现在进了主窗「${main.displayName || main.id}」`
      : '原话仍挂在这只鼠本机 App 数据目录的 home-pending.json 待递行里';
    const report = `【系统】${mouse} 的消息没送进 ${destination}：${reason}（试了 ${attempts} 次）；${where}。`
      .replaceAll('@', '＠');
    say(`分窗失败（${mouse} → ${destination}，${reason}，试了 ${attempts} 次）——${where}`);
    if (main) {
      if (sender) void safely('群里报告投递失败', () => reportGroup(sender, report, false));
      return { id: main.id };
    }
    void safely('叫醒主 agent', () => reportMain(failure.sourceId, sender,
      `${report} 主 agent 请立刻处理，避免工作中长期静默。`, { eventName: '消息送不进去' }));
    return { id: null };
  }

  return { failMessage, reportFailure, senderFor, destinationFor };
}

module.exports = { createSideFailureRoute };