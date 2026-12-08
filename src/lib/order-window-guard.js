'use strict';

const { CLAIM_TARGETS, isCancelClose } = require('./order-state-machine');

const REVIEW_TARGETS = new Set(['accepted', 'rejected']);
const MERGE_TARGETS = new Set(['pending_restart', 'closed', 'rejected']);

function protectedMutation(operation, order, body) {
  if (operation === 'accept' || operation === 'unfreeze' || operation === 'delivery') return true;
  if (operation !== 'transition') return false;
  if (body.commit_hash || body.git_branch) return true;
  const cancelMeta = body.cancelled === true ? { cancelled: true } : undefined;
  if (isCancelClose(order.status, body.to_status, cancelMeta)) return false;
  if (CLAIM_TARGETS[order.status] === body.to_status) return true;
  if (order.status === 'in_progress' && body.to_status === 'submitted') return true;
  if (order.status === 'submitted' && body.to_status === 'rejected') return true;
  return (order.status === 'auditing' && REVIEW_TARGETS.has(body.to_status))
    || (order.status === 'accepted' && MERGE_TARGETS.has(body.to_status));
}

function orderWindowError(window, order, operation, body) {
  if (!order.thread || !protectedMutation(operation, order, body)) return null;
  if (window?.side?.parentThread === order.thread) return null;
  return {
    error: 'order_held_by_side',
    detail: window?.side
      ? `你这个副窗拿的是「${window.side.parentThread}」线；这张单挂在「${order.thread}」线上，归那条线上的副窗。`
      : `这张单挂在「${order.thread}」线上，归那条线上的副窗；主窗不接不交不改。`,
  };
}

function createOrderWindowGuard({ scopedTokens, manager }) {
  function enforce(req, res, order, operation) {
    if (!order.thread || !protectedMutation(operation, order, req.body || {})) return true;
    if (req.mousecrewAuth?.kind !== 'scoped') return true;
    const windowId = scopedTokens.originatingAgent(req.mousecrewAuth.token);
    if (!windowId) return true;
    const error = orderWindowError(manager.get(windowId), order, operation, req.body || {});
    if (!error) return true;
    res.status(409).json(error);
    return false;
  }

  return { enforce };
}

module.exports = { createOrderWindowGuard, orderWindowError };
