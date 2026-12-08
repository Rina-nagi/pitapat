'use strict';

function closeAfterRestart({ selected, authorize, checkDeployment, moveOrder, card }) {
  const waiting = selected.filter((order) => order.status === 'pending_restart')
    .map((order) => ({ order, verdict: authorize(order) }));
  if (waiting.length && waiting.every(({ verdict }) => !verdict.ok)) return waiting[0].verdict;

  const skipped = selected.filter((order) => order.status !== 'pending_restart')
    .map((order) => ({ id: order.id, reason: 'not-pending', status: order.status }));
  const closed = [];
  const unchecked = [];
  const noCommit = [];
  for (const { order: o, verdict } of waiting) {
    if (!verdict.ok) {
      skipped.push({ id: o.id, reason: verdict.error });
      continue;
    }
    const by = verdict.actor;
    const deployment = checkDeployment(o.commit_hash, o.repo);
    if (!deployment.ok) {
      skipped.push({ id: o.id, reason: deployment.reason });
      continue;
    }
    if (deployment.unchecked) unchecked.push(o.id);
    if (deployment.noCommit) noCommit.push(o.id);
    const r = moveOrder(o.id, 'closed', by, 'closed after restart');
    if (!r.ok) {
      skipped.push({ id: o.id, reason: r.error || 'not-closed' });
      continue;
    }
    closed.push(o.id);
    card({
      order_id: o.id, title: o.title, from_status: 'pending_restart', to_status: 'closed',
      actor: by, assignee: r.order.assignee, comment: 'closed after restart',
    });
  }
  return { ok: true, closed, skipped, unchecked, no_commit: noCommit };
}

module.exports = { closeAfterRestart };