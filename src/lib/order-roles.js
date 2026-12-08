'use strict';

const { parseOrderFlow } = require('./delivery-flow');
const { CLAIM_TARGETS, dispatcherOf, resumeTargetOf } = require('./order-state-machine');

function rolesOf(order) {
  const flow = parseOrderFlow(order?.delivery_flow);
  return {
    reviewer: flow?.review.who === 'user' ? 'user' : flow?.review.workspace || null,
    merger: flow?.merge.workspace || null,
    finisher: flow?.after_merge.workspace || null,
  };
}

function blockedRole(order, role, target) {
  const problem = target ? `工作区「${target}」已不在` : `找不到${role === 'reviewer' ? '验收' : '合并'}人`;
  return { ok: false, status: 409, error: `${order.id} ${problem}，请去改这张单的交付流程` };
}

function withOrderRoles(store, deliveryFlow, order) {
  if (order.status === 'draft' || order.delivery_flow) return order;
  const result = deliveryFlow.stamp(order);
  return result.ok ? store.order.getById.get(order.id) : order;
}

function isUserAuth(kind) {
  return kind === 'server' || kind === 'phone';
}

function roleDecision(identity, order, role, actor, kind, status, action) {
  const target = rolesOf(order)[role];
  if (target === 'user' && role === 'reviewer') {
    return isUserAuth(kind)
      ? { ok: true, actor: 'user', role }
      : { ok: false, status: 403, error: `only the reviewer (user) may ${action} ${order.id}` };
  }
  if (!target || !identity.workTargetOf(target)) return blockedRole(order, role, target);
  if (kind !== 'phone' && actor && identity.sameMouse(actor, target)) return { ok: true, actor, role };
  return { ok: false, status, error: `only the ${role} (${target}) may ${action} ${order.id}` };
}

function claimFor(order, toStatus) {
  if (CLAIM_TARGETS[order.status] !== toStatus) return null;
  return order.status === 'submitted' ? 'reviewer' : 'assignee';
}

function checkClaimOwner(identity, order, toStatus, actor, kind) {
  const role = claimFor(order, toStatus);
  if (!role) return { ok: true, actor };
  if (role === 'reviewer') return roleDecision(identity, order, role, actor, kind, 400, 'accept');
  if (!order.assignee) return { ok: false, status: 400, error: `${order.id} has no assignee to accept it` };
  return actor && identity.sameMouse(actor, order.assignee)
    ? { ok: true, actor, role }
    : { ok: false, status: 400, error: `only the assignee (${order.assignee}) may accept ${order.id}; actor is required` };
}

function checkTransitionActor(identity, order, to, actor, kind) {
  const from = order.status;
  if (from === 'accepted') return roleDecision(identity, order, 'merger', actor, kind, 403, 'finish merging');
  if (from === 'pending_restart' && to === 'closed') return checkRestartActor(identity, order, actor, kind);
  if ((from === 'auditing' && ['accepted', 'rejected', 'closed'].includes(to))
      || (from === 'submitted' && to === 'rejected')
      || (from === 'paused' && to === 'closed' && resumeTargetOf(order) === 'auditing')) {
    return roleDecision(identity, order, 'reviewer', actor, kind, 403, 'decide review for');
  }
  return checkClaimOwner(identity, order, to, actor, kind);
}

function checkUnfreezeActor(identity, order, actor, kind) {
  if (actor && kind !== 'phone' && [order.assignee, order.created_by].some(name => identity.sameMouse(actor, name))) {
    return { ok: true, actor };
  }
  return roleDecision(identity, order, 'reviewer', actor, kind, 403, 'withdraw');
}

function checkRestartActor(identity, order, actor, kind) {
  if (isUserAuth(kind) && (kind === 'phone' || !actor || actor === 'user')) return { ok: true, actor: 'user' };
  if (kind === 'server' && !identity.isKnown(actor)) return { ok: true, actor };
  const { merger, finisher } = rolesOf(order);
  if (actor && [merger, finisher, dispatcherOf(order)].some(name => identity.sameMouse(actor, name))) {
    return { ok: true, actor };
  }
  return { ok: false, status: 403, error: 'not-delivery-owner' };
}

module.exports = {
  rolesOf, withOrderRoles, isUserAuth, checkClaimOwner, checkTransitionActor, checkUnfreezeActor, checkRestartActor,
};
