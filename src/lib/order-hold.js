// order-hold.js — one copy of "how an order moves between states, and who hears
// about it". The HTTP endpoints and the thread-ask flow both go through this.
//
// Two things live here together because they always travel together:
//   * the DB half — moveOrder (transition + audit freeze + optional commit
//     backfill), pauseOrder / resumeOrder (blocked_by + pause_reason columns);
//   * the notice half — card (order card into the group), sendNotice (@-mention,
//     group post, optional human notification), wake (sendNotice + freshness).
// The DB half is transaction-boundary work; the notice half is post-commit
// output. pauseOrder/resumeOrder return `effects` so a caller inside a larger
// transaction can commit first, then play them (same rule as thread-asks).

const bus = require('./event-bus');
const {
  canReachClosed,
  checkTransition,
  transition,
  resumeTargetOf,
} = require('./order-state-machine');
const { makeWakeFreshness, ownerOf, orderNoticeRecipient } = require('./wake-freshness');
const { createAuditFreeze } = require('./audit-freeze');
const { mouseNameOf, normalizeHomeIdentity } = require('./identity');
const { reposForOrder, verifyCommit, SHA_RE } = require('./commit-verify');

function sameNormalizedAgent(identity, left, right) {
  if (left == null || right == null) return false;
  return identity.normalizeAgentId(left) === identity.normalizeAgentId(right);
}

function namedOrderTarget(name, identity, workspace) {
  const target = identity.workTargetOf(name);
  const key = name.trim().toLowerCase();
  if (target?.kind === 'workspace' || target?.id.toLowerCase() === key) return target;
  const matches = workspace.workspaces().filter(space => {
    if (target ? space.id !== target.workspaceId : !identity.sameMouse(name, space.id)) return false;
    const home = normalizeHomeIdentity(space.homeIdentity);
    const names = [space.displayName, mouseNameOf(space), home?.name, ...(home?.aliases || [])];
    return names.some(alias => alias?.toLowerCase() === key);
  });
  if (matches.length !== 1) return target;
  const { id } = matches[0];
  return { kind: 'workspace', id, workspaceId: id };
}

function orderWakeAddress(order, recipient, identity, workspace, named = false) {
  const target = named ? namedOrderTarget(recipient, identity, workspace) : identity.workTargetOf(recipient);
  if (!target) return null;
  const id = named ? target.id : orderNoticeRecipient(order, recipient, identity);
  const window = workspace.get(id);
  const workspaceId = named ? (target.kind === 'workspace' ? target.workspaceId : null)
    : window?.workspace || identity.workspaceIdOf(id);
  if (!workspaceId || (!named && window?.side)) {
    return { id, windowId: window?.id, directMain: named && window && !window.side };
  }
  const thread = order.thread?.trim();
  if (!thread) {
    const main = workspace.mainWindow(workspaceId);
    if (!main && named) return null;
    return { id: main?.id || id, windowId: main?.id, directMain: named };
  }
  const side = workspace.workspaceWindows(workspaceId).find(agent => agent.side?.parentThread === thread);
  return { id: workspaceId, windowId: side?.id };
}

function createOwnerWake(identity) {
  return function wakeOwner(recipient, text, title = '新工作', actor, options = {}) {
    if (!recipient) return;
    const known = typeof identity.isKnown !== 'function' || identity.isKnown(recipient);
    if (!known) {
      process.stderr.write(`${options.logLabel || 'plan-done wake'}: unknown recipient "${recipient}"\n`);
      return;
    }
    const recipientId = identity.normalizeAgentId(recipient);
    if (sameNormalizedAgent(identity, actor, recipientId)) return;
    const mention = identity.displayNameOf(recipientId);
    const content = `@${mention} ${text}`;
    bus.emit('group:dispatch_mentions', {
      content, sender: 'system', caller: options.caller || 'thread:plan-done', to: [recipientId],
    });
    bus.emit('group:post', { role: 'user', content, sender: 'system',
      extraMeta: { to: [recipientId], ...(options.orderId ? { order_id: options.orderId } : {}) } });
  };
}

function createOrderHold({ store, identity, notifier, takeBudget, verifyRepos = {}, projects = null,
  deliveryFlow }) {
  const auditFreeze = createAuditFreeze(store);
  const wakeOwner = createOwnerWake(identity);
  const { sendNotice, wake } = createOrderNotices({ store, identity, notifier });
  const spendVerifyBudget = typeof takeBudget === 'function' ? takeBudget : () => true;

  function prepareDelivery(o, { commit_hash, git_branch }) {
    const claimed = commit_hash ? String(commit_hash).trim() : '';
    const branch = git_branch ? String(git_branch).trim() : '';
    const selected = reposForOrder(o, verifyRepos, projects);
    if (!claimed) {
      return {
        claimed, branch, repoKnown: selected.known, repoCount: selected.paths.length,
        report: null, timelineMeta: { git_branch: branch || undefined },
      };
    }

    let report;
    if (!SHA_RE.test(claimed)) report = { verified: false, reason: 'malformed-commit' };
    else if (!spendVerifyBudget()) report = { verified: false, reason: 'verify-rate-limited' };
    else if (selected.reason) report = { verified: false, reason: selected.reason };
    else report = verifyCommit(claimed, selected.paths, { allowNoRemote: true });

    const hasFiles = report.verified || (report.reason === 'no-remote' && Array.isArray(report.files));
    const storedCommit = report.commit || claimed;
    return {
      claimed, branch, report, repoKnown: selected.known, repoCount: selected.paths.length,
      storedCommit,
      files: hasFiles ? report.files : null,
      timelineMeta: {
        commit: storedCommit,
        git_branch: branch || undefined,
        files_verified: !!report.verified,
        ...(hasFiles ? { files_count: report.files.length } : {}),
        ...(!report.verified ? { verify_reason: report.reason } : {}),
      },
    };
  }

  function deliveryProblems(prepared) {
    const report = prepared && prepared.report;
    if (!report) return [];
    if (report.reason === 'malformed-commit') {
      return [{ line: '提交号', why: '不是提交号：要写 7～40 位十六进制 Git 提交号' }];
    }
    if (report.reason === 'commit-not-on-origin') {
      return [{ line: '提交号', why: '这个提交在本机，但还没推到 origin；先推送再交' }];
    }
    if (report.reason === 'commit-not-found-locally') {
      return [{
        line: '提交号',
        why: `查了 ${prepared.repoCount} 个仓都没找到：可能写错了，或者提交只在别的克隆里、这边还没 fetch；后一种可以带理由放行`,
      }];
    }
    return [];
  }

  function applyDelivery(o, prepared) {
    if (!prepared.claimed) {
      if (prepared.branch) store.order.setBranch.run(prepared.branch, o.id);
      return { timelineMeta: prepared.timelineMeta, report: null };
    }
    store.order.setCommitFields.run(
      prepared.storedCommit,
      prepared.branch || o.git_branch || null,
      prepared.files ? JSON.stringify(prepared.files) : null,
      o.id,
    );
    return { timelineMeta: prepared.timelineMeta, report: prepared.report };
  }

  const moveOrder = store.transaction((orderId, toStatus, actor, comment, meta, delivery) => {
    const before = store.order.getById.get(orderId);
    if (!before) return { ok: false, error: 'order not found' };
    const gate = checkTransition(before.status, toStatus);
    if (!gate.ok) return gate;
    const now = new Date().toISOString();
    const leavingDraft = before.status === 'draft' && (toStatus === 'assigned' || toStatus === 'in_progress');
    const copying = !before.delivery_flow && (leavingDraft || before.status !== 'draft');
    const copied = copying ? deliveryFlow.copyFor(before.project_id, now) : { ok: true, flow: null };
    if (!copied.ok && !(before.status === 'pending_restart' && toStatus === 'closed')) {
      return { ok: false, status: copied.status, error: copied.body.error, body: copied.body };
    }
    const prepared = delivery ? (delivery.prepared || prepareDelivery(before, delivery)) : null;
    const commitMeta = prepared ? applyDelivery(before, prepared) : null;
    const timelineMeta = {
      ...(copied.flow ? { delivery_flow: copied.flow.source } : {}),
      ...(commitMeta ? commitMeta.timelineMeta : {}),
      ...(meta || {}),
    };
    const result = transition(
      store,
      orderId,
      toStatus,
      actor,
      comment,
      Object.keys(timelineMeta).length ? timelineMeta : undefined,
    );
    if (!result.ok) return result;
    if (copied.flow) deliveryFlow.stamp(before, now);

    const auditChange = auditFreeze.applyOnTransition(
      result.order,
      before.status,
      toStatus,
      actor,
    );
    for (const resumedId of result.autoResumed || []) {
      const resumed = store.order.getById.get(resumedId);
      auditFreeze.applyOnTransition(resumed, 'paused', resumed.status, 'system');
    }
    return {
      ...result,
      order: store.order.getById.get(orderId),
      auditChange,
      commitMeta,
    };
  });

  const updateDelivery = store.transaction(({ id, prepared, actor, note, forceReason }) => {
    const before = store.order.getById.get(id);
    const from = { commit_hash: before.commit_hash, git_branch: before.git_branch };
    const commitMeta = applyDelivery(before, prepared);
    const after = store.order.getById.get(id);
    store.log.insert.run(id, actor || 'unknown', 'delivery', JSON.stringify({
      from,
      to: { commit_hash: after.commit_hash, git_branch: after.git_branch },
      verified: prepared.report ? prepared.report.verified : null,
      ...(prepared.report && !prepared.report.verified ? { reason: prepared.report.reason } : {}),
      note,
      ...(forceReason ? { forced: { reason: forceReason, problems: deliveryProblems(prepared) } } : {}),
    }));
    return { order: after, commitMeta };
  });

  function card({ order_id, title, from_status, to_status, actor, assignee, comment }) {
    const payload = { type: 'order_card', order_id, title, from_status, to_status, actor, assignee, comment: comment || null };
    bus.emit('group:post', {
      role: 'system', content: JSON.stringify(payload), sender: 'system',
      archiveType: 'order_card', extraMeta: { type: 'order_card' }, broadcast: payload,
    });
  }

  // ---------- pause / resume ----------

  // DB-only pause: existence + blocked_by checks, moveOrder, block fields.
  // Returns { ok, order, status?, error?, effects } — effects carry the card.
  const pauseOrder = store.transaction(({ id, actor, blocked_by, reason, sourceWindowId, workspace }) => {
    const o = store.order.getById.get(id);
    if (!o) return { ok: false, status: 404, error: 'order not found' };

    // Refuse to block on an order that does not exist. Without this the order pauses
    // successfully, is never chased (paused work is deliberately not nagged), and dies
    // quietly waiting for something that was never coming.
    if (blocked_by) {
      const blocker = store.order.getById.get(blocked_by);
      if (!blocker) {
        return { ok: false, status: 400, error: `blocked_by "${blocked_by}" is not an existing order` };
      }
      if (!canReachClosed(blocker.status)) {
        return { ok: false, status: 400,
          error: `blocked_by "${blocked_by}" is ${blocker.status} and cannot reach closed again` };
      }
    }
    const result = moveOrder(o.id, 'paused', actor || 'unknown', reason);
    if (!result.ok) return { ok: false, status: result.status || 400, error: result.error, body: result.body };
    store.order.setBlockFields.run(blocked_by || null, reason || null, o.id);
    const after = store.order.getById.get(o.id);
    const recipient = ownerOf(after);
    const address = sourceWindowId && orderWakeAddress(after, recipient, identity, workspace);
    const self = sourceWindowId ? address?.windowId === sourceWindowId : identity.sameMouse(actor, recipient);
    const reasonLine = String(reason || '').split(/\r?\n/, 1)[0].trim().slice(0, 120) || '没写理由';
    const actorName = identity.displayNameOf(identity.normalizeAgentId(actor || 'unknown'));
    const effects = [{ type: 'card', order_id: o.id, title: o.title, from_status: o.status,
      to_status: 'paused', actor, assignee: o.assignee, comment: reason }];
    if (recipient && !self) {
      effects.push({
        type: 'wake', order: after, recipient,
        text: `${o.id}（${o.title}）被 ${actorName} 挂起，理由：${reasonLine}。这张单先停手：不提交、不交审、不放回，改动留在工作树里，等放回的通知。`,
        title: '工单已挂起', actor,
        options: { pushToPhone: false, immediateInterjection: true, address },
      });
    }
    return { ok: true, order: after, effects };
  });

  const resumeOrder = store.transaction(({ id, actor }) => {
    const o = store.order.getById.get(id);
    if (!o) return { ok: false, status: 404, error: 'order not found' };
    if (o.status !== 'paused') {
      return { ok: false, status: 400, error: `${o.id} is ${o.status}; only paused orders can be resumed` };
    }
    const target = resumeTargetOf(o);
    const resumeGate = checkResumeTarget(o, target);
    if (!resumeGate.ok) return { ok: false, status: 400, error: resumeGate.error };
    const result = moveOrder(o.id, target, actor || 'unknown', 'resumed');
    if (!result.ok) return { ok: false, status: result.status || 400, error: result.error, body: result.body };
    store.order.setBlockFields.run(null, null, o.id);
    const after = result.order;
    return {
      ok: true, order: store.order.getById.get(o.id), result,
      effects: [
        { type: 'card', order_id: o.id, title: o.title, from_status: o.status,
          to_status: target, actor, assignee: o.assignee },
        { type: 'wake', order: after, recipient: ownerOf(after),
          text: `unblocked — back to ${target} on ${o.id} (${o.title}).`,
          title: 'unblocked', actor },
      ],
    };
  });

  function checkResumeTarget(order, toStatus) {
    if (order.status === 'paused' && toStatus !== 'closed') {
      const target = resumeTargetOf(order);
      if (toStatus !== target) {
        return {
          ok: false,
          error: `${order.id} was paused from ${target}; it cannot resume to ${toStatus}`,
        };
      }
    }
    return { ok: true };
  }

  // Run the post-commit notices a pause/resume produced.
  function play(effects) {
    for (const e of effects || []) {
      if (e.type === 'card') card(e);
      else if (e.type === 'wake') wake(e.order, e.recipient, e.text, e.title, e.actor, e.options);
    }
  }

  return {
    moveOrder, updateDelivery, prepareDelivery, deliveryProblems,
    pauseOrder, resumeOrder, checkResumeTarget, card, sendNotice, wake, wakeOwner, play,
  };
}

function deliveryActionOf(status) {
  if (status === 'submitted' || status === 'auditing') return '验收';
  return status === 'accepted' ? '合并' : null;
}

function reportUnavailableRecipient(identity, order, recipient, action) {
  if (!action || identity.workTargetOf(recipient)) return false;
  bus.emit('group:post', { role: 'system', sender: 'system',
    content: `${order.id} 该叫 ${recipient} ${action}，但它已不在：去改这张单的交付流程`,
    extraMeta: { order_id: order.id } });
  return true;
}

function createOrderNotices({ store, identity, notifier }) {
  function sendNotice(order, recipient, text, title, actor, freshness, options = {}) {
    if (!recipient || recipient === 'user') return;
    if (reportUnavailableRecipient(identity, order, recipient, options.roleAction)) return;
    const recipientId = options.address?.id || orderNoticeRecipient(order, recipient, identity);
    if (!options.address && sameNormalizedAgent(identity, actor, recipientId)) return;
    const mention = identity.displayNameOf(recipientId);
    const content = `@${mention} ${text}`;
    // record 记单标：递「有活」的通知带它，收到那段会话把这单记进会话索引；
    // 派单人、留言提醒那类只是知会的通知不带（见 order-notice-record.js）。
    bus.emit('group:dispatch_mentions', {
      content, sender: 'system', caller: options.caller || 'order:wake',
      // orderRef would re-route a main-window id through the order's thread.
      ...(!options.address?.directMain ? { orderRef: { id: order.id, record: options.record === true } } : {}),
      to: [recipientId],
      ...(freshness ? { freshness } : {}),
      ...(options.immediateInterjection ? { immediateInterjection: true } : {}),
    });
    bus.emit('group:post', { role: 'user', content, sender: 'system',
      extraMeta: { to: [recipientId], order_id: order.id } });
    if (notifier && options.pushToPhone !== false) {
      notifier.send(title, `${order.id} @${mention}: ${order.title}`).catch(() => {});
    }
  }

  function wake(order, recipient, text, title = 'new work', actor, options = {}) {
    if (!recipient || recipient === 'user') return;
    const recipientId = options.address?.id || orderNoticeRecipient(order, recipient, identity);
    const status = order.status === 'paused' ? resumeTargetOf(order) : order.status;
    sendNotice(order, recipient, text, title, actor,
      makeWakeFreshness(store, order.id, { enqueuedStatus: order.status, recipient: recipientId, identity }),
      { ...options, roleAction: deliveryActionOf(status), record: options.record !== false });
  }

  return { sendNotice, wake };
}

module.exports = { createOrderHold, createOwnerWake, createOrderNotices, deliveryActionOf, reportUnavailableRecipient, orderWakeAddress };
