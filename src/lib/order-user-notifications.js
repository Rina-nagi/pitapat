'use strict';

const { rolesOf } = require('./order-roles');

const REVIEW_STATES = ['submitted', 'auditing'];

function reviewMessage(order) {
  return { title: `${order.id} 等你验收`, body: order.title };
}

function reviewNotifications(store) {
  return store.db.prepare(`SELECT id, title, status, audit_revision, delivery_flow, updated_at
      FROM work_orders WHERE status IN (?, ?)`)
    .all(...REVIEW_STATES)
    .filter(order => rolesOf(order).reviewer === 'user')
    .sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at))
    .slice(0, 25)
    .map(order => ({
      ...reviewMessage(order), id: `order-review-${order.id}-${order.audit_revision + Number(order.status === 'submitted')}`,
      kind: 'approval', orderId: order.id, windowId: null, closed: false, revision: 1,
    }));
}

function pushUserReview(phonePush, order) {
  const { title, body } = reviewMessage(order);
  return phonePush?.notify('order_review', order.id, title, `${title}：${body}`, [], `order-review-${order.id}`);
}

module.exports = { reviewNotifications, pushUserReview };
