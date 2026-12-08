const { ownerOf } = require('./wake-freshness');
const { terminalCommandHint } = require('./order-notice-command');
const { pushUserReview } = require('./order-user-notifications');

function notifyDeliveryOwner({ workspace, wake, phonePush, identity }, order, actor) {
  const owner = ownerOf(order);
  if (order.status === 'submitted') {
    if (owner === 'user') return pushUserReview(phonePush, order);
    const hint = terminalCommandHint(workspace, owner, `mousecrew accept ${order.id} -s ${owner}`);
    return wake(order, owner, `${order.id} 等你验收。用 order_accept 接审并冻结这一版${hint}；核交付说明开头存下的六行、diff、合同和 delivery_forced。通过用 order_audit_pass 带 rev，退回用 order_audit_fail 带 rev 和原因。`, '工单等你验收', actor);
  }
  if (order.status === 'accepted' && !identity.sameMouse(owner, actor)) {
    return wake(order, owner, `${order.id} 已过审，等你合并。把 rev ${order.audit_revision} 合进主干，合好用 order_merged 带 rev。`, '工单等你合并', actor);
  }
}

function notifyFlowChange(deps, before, order) {
  if (!['submitted', 'accepted'].includes(order.status)) return;
  const previous = ownerOf(before);
  const current = ownerOf(order);
  if (previous === current || deps.identity.sameMouse(previous, current)) return;
  if (previous && previous !== 'user' && deps.identity.workTargetOf(previous)) {
    deps.sendNotice(order, previous, `${order.id} 的交付流程改了，这一步不归你了。`,
      '工单交付流程已改', null, null, { pushToPhone: false });
  }
  notifyDeliveryOwner(deps, order);
}

function createTransitionWake(deps) {
  const { workspace, wake } = deps;
  function wakeForTransition(before, after, toStatus, actor) {
    if (toStatus === 'assigned') {
      const hint = terminalCommandHint(workspace, after.assignee, `mousecrew accept ${after.id} -s ${after.assignee}`);
      wake(after, after.assignee, `new work on ${after.id}: ${after.title}. Accept it with the order_accept tool${hint}.`, 'new work', actor);
      return;
    }
    if (toStatus === 'submitted' || toStatus === 'accepted') {
      notifyDeliveryOwner(deps, after, actor);
      return;
    }
    if (toStatus === 'rejected') {
      const reason = before.status === 'accepted' ? '合并不成，已退回' : '验收未通过，已退回';
      wake(after, after.assignee, `${after.id} ${reason}。用 order_accept 接回，再用 order_show 看原因。改完带提交号和交付参数（tier、types 它们），用 order_advance 重交。`, '工单已退回', actor);
      return;
    }
    if (toStatus !== 'in_progress') return;

    const bySource = {
      draft: { title: 'new work', text: `new work on ${after.id}: ${after.title}.` },
      assigned: { title: 'work accepted', text: `${after.id} was accepted and is now in progress.` },
      rejected: { title: 'changes requested', text: `${after.id} was rejected and is ready for another pass.` },
      paused: { title: 'unblocked', text: `${after.id} is unblocked and back in progress.` },
      pending_restart: { title: 'returned to work', text: `${after.id} was returned for more work.` },
    };
    const notice = bySource[before.status] || {
      title: 'work resumed',
      text: `${after.id} moved from ${before.status} back to in progress.`,
    };
    wake(after, after.assignee, notice.text, notice.title, actor);
  }

  return wakeForTransition;
}

module.exports = { createTransitionWake, notifyFlowChange };
