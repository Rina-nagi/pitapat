// routes/orders.js — the work-order API.
//
// Order of operations in the transition endpoint matters more than it looks: legality is
// checked before anything expensive runs. See order-state-machine.checkTransition.

const express = require('express');
const bus = require('../lib/event-bus');
const {
  STATES,
  CLAIM_TARGETS,
  isCancelClose,
  requiresCancel,
  dispatcherOf,
  resumeTargetOf,
  checkTransition,
} = require('../lib/order-state-machine');
const {
  makeDeploymentCheck,
  makeVerifyBudget,
} = require('../lib/commit-verify');
const { ownerOf } = require('../lib/wake-freshness');
const { createAuditFreeze } = require('../lib/audit-freeze');
const { findProject } = require('../lib/project-validation');
const { createOrderThreadLink } = require('../lib/order-thread-link');
const { createOrderAssignment } = require('../lib/order-assignment');
const { orderLanded } = require('../lib/thread-metadata');
const { createPlanDone } = require('../lib/thread-plan-done');
const { createOrderHold } = require('../lib/order-hold');
const { createOrderWindowGuard } = require('../lib/order-window-guard');
const { listOrders } = require('../lib/order-list');
const { requestThreadActor } = require('../lib/thread-visibility');
const { checkDeliveryGate, DELIVERY_ADVANCE_HINT, DELIVERY_REFRESH_HINT } = require('../lib/delivery-header');
const { writeOrderLog } = require('../lib/order-comment-gate');
const { overLimit, transitionKind } = require('../lib/order-body-limits');
const { deliveryAskProblems } = require('../lib/ask-words');
const { createDispatcherNotify } = require('../lib/dispatcher-notify');
const { terminalCommandHint } = require('../lib/order-notice-command');
const { createTransitionWake } = require('../lib/order-transition-wake');
const { selectionOf } = require('../lib/order-brain');
const { orderDetailView } = require('../lib/order-detail-view');
const { scopedRoute } = require('../lib/require-token');
const deviceKeyMay = require('../lib/device-key-may');
const { isUserAuth, rolesOf, withOrderRoles, checkClaimOwner, checkTransitionActor, checkUnfreezeActor, checkRestartActor } = require('../lib/order-roles');

function createOrdersRouter({ store, identity, workspace, notifier, requireToken, config, projects, orderHold, scopedTokens, manager, orderBrain, deliveryFlow, phonePush }) {
  const threadLink = createOrderThreadLink(store, isCancelClose);
  const router = express.Router();
  const takeBudget = makeVerifyBudget(config.verifyBudget || {});
  const verifyRepos = config.verifyRepos || {};
  const deployTrees = config.deployTrees || {};
  const auditFreeze = createAuditFreeze(store);
  const hold = orderHold || createOrderHold({ store, identity, notifier, takeBudget, verifyRepos, projects, deliveryFlow });
  const planDone = createPlanDone({ store, hold, isCancelClose });
  const {
    moveOrder, updateDelivery, prepareDelivery, deliveryProblems,
    card, sendNotice, wake, wakeOwner,
  } = hold;
  const dispatcherNotify = createDispatcherNotify({ identity, workspace, wakeOwner, sendNotice });
  const orderWindow = createOrderWindowGuard({ scopedTokens, manager });
  const sourceWindowOf = req => req.mousecrewAuth?.kind === 'scoped'
    ? scopedTokens.originatingAgent(req.mousecrewAuth.token) : null;
  const assignment = createOrderAssignment({ identity, workspace });
  router.use(requireToken, (req, res, next) => {
    const route = /^\/api\/orders(?:\/|$)/i.test(req.path) && scopedRoute({ method: req.method, path: req.path.toLowerCase().replace(/\/$/, '') });
    if (route?.bodyIdentity && !deviceKeyMay(req, { mouse: req.body?.[route.bodyIdentity] })) return res.status(403).json({ error: 'forbidden' });
    next();
  });
  function createOrder(prefix, fields) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const n = (store.order.maxSeqForPrefix.get(prefix.length + 2, `${prefix}-%`).n || 0) + 1;
      const id = `${prefix}-${String(n).padStart(3, '0')}`;
      try {
        store.order.create.run({ id, ...fields });
        return store.order.getById.get(id);
      } catch (error) {
        if (!String(error.message).includes('UNIQUE constraint failed: work_orders.id')) throw error;
      }
    }
    return null;
  }

  const snapshot = (order) => withOrderRoles(store, deliveryFlow, order);
  const wakeForTransition = createTransitionWake({ workspace, wake, phonePush, identity });

  const setBrain = store.db.prepare('UPDATE work_orders SET brain=? WHERE id=?');

  // ---------- read ----------

  router.get('/api/orders', (req, res) => {
    const { status, body } = listOrders({ store, assignment }, req.query);
    res.status(status).json(body);
  });

  router.get('/api/orders/:id', (req, res) => {
    const o = store.order.getById.get(req.params.id);
    if (!o) return res.status(404).json({ error: 'order not found' });
    const view = orderDetailView(
      o.timeline ? JSON.parse(o.timeline) : [], store.log.byOrder.all(o.id), req.query, o.id, o.delivery_flow,
    );
    if (view.error) return res.status(400).json(view.error);
    res.json({ ...o, ...selectionOf(o), ...view, revisions: store.orderRevision.byOrder.all(o.id) });
  });

  router.get('/api/orders/meta/states', (req, res) => res.json({ states: STATES }));

  // ---------- create ----------

  router.post('/api/orders', async (req, res, next) => {
    const { title, description, assignee, repo, project_id, actor, thread, step } = req.body || {};
    if (!title) return res.status(400).json({ error: 'title required' });

    const projectResult = findProject(projects, project_id);
    if (projectResult.status) {
      return res.status(projectResult.status).json(projectResult.body);
    }
    const { project } = projectResult;
    const link = threadLink.validate({ thread, step, project: project_id || null });
    if (link.error) return res.status(400).json({ error: link.error });

    // Ownership is checked at creation, not left to good manners. Assigning work to an
    // agent that does not own the repo is how changes end up in the wrong tree, and that
    // is measured in days to unwind, not minutes.
    const checked = assignee ? assignment.validate(assignee, { repo, thread: link.thread }) : null;
    if (checked?.status) return res.status(checked.status).json(checked.body);
    const target = checked?.target || null;
    const selected = Object.hasOwn(req.body || {}, 'brain')
      ? await orderBrain.prepare(req, res, { assignee: target?.id, thread: link.thread }) : null;
    if (Object.hasOwn(req.body || {}, 'brain') && !selected) return;

    const now = new Date().toISOString();
    let order;
    try {
      order = store.transaction(() => {
        const created = createOrder(project ? project.prefix : (config.orderPrefix || 'WO'), {
          project_id: project_id || null, title, description: description || null,
          status: 'draft', assignee: target?.id || null, repo: repo || null,
          created_by: actor || 'unknown',
          timeline: JSON.stringify([{ status: 'draft', actor: actor || 'unknown', ts: now }]),
        });
        // work_orders.thread always names the main thread; attaching to a branch
        // writes the order id onto the branch's own plan item instead.
        if (created && selected) setBrain.run(JSON.stringify(selected), created.id);
        if (created && link.thread) threadLink.setThread.run(link.thread, created.id);
        if (created && step !== undefined) {
          threadLink.setOrder.run(created.id, link.stepThread || link.thread, Number(step));
        }
        return created ? store.order.getById.get(created.id) : null;
      })();
    } catch (error) {
      return next(error);
    }
    if (!order) {
      const prefix = project ? project.prefix : (config.orderPrefix || 'WO');
      return res.status(409).json({
        error: 'could not allocate an order id',
        detail: `prefix ${prefix} — 5 attempts all collided`,
      });
    }
    card({
      order_id: order.id, title: order.title, from_status: null, to_status: 'draft',
      actor: actor || 'unknown', assignee: order.assignee, comment: 'created',
    });
    res.json(order);
  });

  // ---------- dispatch / accept ----------

  router.post('/api/orders/:id/dispatch', async (req, res, next) => {
    try {
      const o = store.order.getById.get(req.params.id);
      if (!o) return res.status(404).json({ error: 'order not found' });
      const { assignee, actor } = req.body || {};
      if (!assignee && !o.assignee) return res.status(400).json({ error: 'dispatch requires an assignee' });
      if (!['draft', 'assigned'].includes(o.status)) {
        return res.status(400).json({ error: `${o.id} is ${o.status}; only draft can be dispatched and assigned can be re-dispatched` });
      }
      const checked = assignee ? assignment.validate(assignee, { repo: o.repo, thread: o.thread }) : assignment.validateStored(o);
      if (checked.status) return res.status(checked.status).json(checked.body);
      const needsBrain = Object.hasOwn(req.body || {}, 'brain') || o.brain;
      const selected = needsBrain ? await orderBrain.prepare(req, res, { ...o, assignee: checked.target.id }) : null;
      if (needsBrain && !selected) return;
      let moved;
      try {
        moved = store.transaction(() => {
          const current = store.order.getById.get(o.id);
          if (current.status !== o.status || current.assignee !== o.assignee || current.brain !== o.brain) {
            throw new Error('单已改变，请重新读单再派');
          }
          if (assignee) {
            store.order.setAssignee.run(checked.target.id, o.id);
            store.log.insert.run(o.id, actor || 'unknown', 'assign', checked.target.id);
          }
          if (selected) setBrain.run(JSON.stringify(selected), o.id);
          const result = o.status === 'draft' ? moveOrder(o.id, 'assigned', actor || 'system', 'dispatched')
            : { ok: true, order: store.order.getById.get(o.id) };
          if (!result.ok) throw Object.assign(new Error(result.error), { status: result.status, body: result.body });
          return result;
        })();
      } catch (error) {
        return res.status(error.status || 400).json(error.body || { error: error.message });
      }
      if (o.status === 'draft') card({
        order_id: o.id, title: o.title, from_status: 'draft', to_status: 'assigned',
        actor: actor || 'system', assignee: moved.order.assignee, comment: 'dispatched',
      });
      const current = moved.order;
      const hint = terminalCommandHint(workspace, current.assignee, `mousecrew accept ${current.id} -s ${current.assignee}`);
      wake(current, current.assignee, `new work on ${current.id}: ${current.title}. Accept it with the order_accept tool${hint}.`, 'new work', req.body && req.body.actor);
      res.json({ ok: true, order: current });
    } catch (error) { next(error); }
  });

  router.post('/api/orders/:id/accept', (req, res) => {
    const o = store.order.getById.get(req.params.id);
    if (!o) return res.status(404).json({ error: 'order not found' });
    const toStatus = CLAIM_TARGETS[o.status];
    if (!toStatus || o.status === 'draft') {
      return res.status(400).json({
        error: `accept is only valid for assigned, submitted, or rejected orders; ${o.id} is ${o.status}`,
      });
    }
    if (!orderWindow.enforce(req, res, o, 'accept')) return undefined;
    const claim = checkClaimOwner(identity, snapshot(o), toStatus, req.body?.actor, req.mousecrewAuth?.kind);
    if (!claim.ok) return res.status(claim.status).json({ error: claim.error });
    const { actor } = claim;
    const result = moveOrder(o.id, toStatus, actor, `${claim.role} accepted`);
    if (!result.ok) return res.status(result.status || 400).json(result.body || { error: result.error });
    card({
      order_id: o.id, title: o.title, from_status: o.status, to_status: toStatus,
      actor, assignee: result.order.assignee, comment: `${claim.role} accepted`,
    });
    res.json({ ok: true, order: result.order, from: o.status, to: toStatus, ...result.auditChange });
  });

  // ---------- transition ----------

  router.post('/api/orders/:id/transition', (req, res) => {
    const {
      to_status, actor: requestedActor, comment, commit_hash, git_branch, force_reason,
      cancelled, audit_revision, delivery,
    } = req.body || {};
    const o = store.order.getById.get(req.params.id);
    if (!o) return res.status(404).json({ error: 'order not found' });
    if (!to_status) return res.status(400).json({ error: 'to_status required' });

    // Gate first. Everything below this line may cost real work.
    const gate = checkTransition(o.status, to_status);
    if (!gate.ok) return res.status(400).json({ error: gate.error });
    if (!orderWindow.enforce(req, res, o, 'transition')) return undefined;
    const resumeGate = hold.checkResumeTarget(o, to_status);
    if (!resumeGate.ok) return res.status(400).json({ error: resumeGate.error });
    if (o.status === 'auditing' && to_status === 'in_progress') {
      return res.status(409).json({
        error: `${o.id} is in review; withdraw it with the unfreeze endpoint so actor, reason, and gate notification are enforced`,
      });
    }

    if (cancelled !== undefined && typeof cancelled !== 'boolean') {
      return res.status(400).json({ error: 'cancelled must be a boolean' });
    }
    if (cancelled === true && to_status !== 'closed') {
      return res.status(400).json({ error: 'cancelled can only be used with a transition to closed' });
    }
    if (requiresCancel(o.status, to_status) && cancelled !== true) {
      return res.status(400).json({ error: `${o.status} -> ${to_status} requires cancelled: true` });
    }
    if (o.status === 'accepted' && cancelled === true) {
      return res.status(400).json({ error: '退回合不进去的单，不要把它记成已合或撤单' });
    }
    const isCancellation = isCancelClose(o.status, to_status, { cancelled });
    const tooLong = isUserAuth(req.mousecrewAuth?.kind) ? null : overLimit(transitionKind(o.status, to_status), comment, o.id);
    if (tooLong || (isCancellation && !String(comment || '').trim())) {
      return res.status(400).json(tooLong || { error: 'a cancellation or void requires a reason' });
    }

    const action = checkTransitionActor(identity, snapshot(o), to_status, requestedActor, req.mousecrewAuth?.kind);
    if (!action.ok) return res.status(action.status).json({ error: action.error });
    const { actor } = action;
    if (o.status === 'pending_restart' && to_status === 'closed') {
      const deployment = makeDeploymentCheck(deployTrees)(o.commit_hash, o.repo);
      if (!deployment.ok) return res.status(409).json({ error: deployment.reason });
    }
    if (commit_hash || git_branch) {
      const blocked = auditFreeze.freezeBlocks(o);
      if (blocked) return res.status(409).json(blocked);
      if (o.status === 'accepted' || o.status === 'pending_restart') return res.status(409).json({ error: '已过审，不能替换交付版本' });
    }

    const revisionGate = auditFreeze.checkRevision(o, to_status, audit_revision);
    if (!revisionGate.ok) {
      return res.status(revisionGate.status).json({
        error: revisionGate.error,
        ...(revisionGate.audit_revision ? { audit_revision: revisionGate.audit_revision } : {}),
      });
    }

    const deliveryGate = to_status === 'submitted' && identity.sameMouse(actor, o.assignee);
    const prepared = commit_hash || git_branch || deliveryGate ? prepareDelivery(o, { commit_hash, git_branch }) : null;
    let deliveryForced = null;
    let deliveryHeader = null;
    if (deliveryGate) {
      deliveryHeader = checkDeliveryGate({
        delivery, note: comment, prepared, commitHash: commit_hash,
        logs: store.log.byOrder.all(o.id), dispatcher: dispatcherOf(o), sameMouse: identity.sameMouse,
        askProblems: deliveryAskProblems({ text: comment, order: o, identity, workspace, dispatcher: dispatcherOf(o) }),
      });
      const problems = [...deliveryHeader.problems, ...deliveryProblems(prepared)];
      if (problems.length && !(typeof force_reason === 'string' && force_reason.trim())) {
        return res.status(400).json({
          error: 'delivery_header', problems, hint: DELIVERY_ADVANCE_HINT,
        });
      }
      if (problems.length) deliveryForced = { reason: force_reason.trim(), problems };
    }

    const mainWasFull = planDone ? Boolean(planDone.full(o.thread)) : false;
    const transitionComment = isCancellation
      ? `${o.status === 'auditing' || resumeTargetOf(o) === 'auditing' ? 'voided' : 'cancelled'}: ${String(comment).trim()}`
      : deliveryHeader
        ? `${deliveryHeader.header}\n\n${typeof comment === 'string' ? comment.replace(/^\s+/, '') : ''}`
        : comment;

    const result = moveOrder(
      o.id,
      to_status,
      actor || 'unknown',
      transitionComment,
      {
        ...(isCancellation ? { cancelled: true } : {}),
        ...(deliveryForced ? { delivery_forced: deliveryForced } : {}),
      },
      commit_hash || git_branch ? { commit_hash, git_branch, prepared } : null,
    );
    if (!result.ok) return res.status(result.status || 400).json(result.body || { error: result.error });

    card({
      order_id: o.id, title: o.title, from_status: o.status, to_status,
      actor: actor || 'unknown', assignee: result.order.assignee, comment: transitionComment,
    });

    manager.emit('order-card', {
      type: 'order_card', order_id: o.id, title: o.title, from_status: o.status, to_status,
      actor: actor || 'unknown', assignee: result.order.assignee, comment: transitionComment || null,
    });

    wakeForTransition(o, result.order, to_status, actor);
    dispatcherNotify.afterTransition({
      before: o, order: result.order, actor, comment: transitionComment, isCancellation,
    });
    planDone?.afterOrderTransition({
      order: result.order,
      wasLanded: orderLanded(o, isCancelClose),
      wasFull: mainWasFull,
      actor,
    });
    for (const rid of result.autoResumed || []) {
      const ro = store.order.getById.get(rid);
      card({ order_id: rid, title: ro.title, from_status: 'paused', to_status: ro.status, actor: 'system', assignee: ro.assignee, comment: `auto-resume: ${o.id} closed` });
      wake(ro, ownerOf(ro), `${o.id} closed, so ${rid} (${ro.title}) is unblocked.`, 'unblocked');
    }
    for (const rid of result.blockedSkipped || []) {
      const ro = store.order.getById.get(rid);
      if (!ro) continue;
      const detail = `${o.id} was cancelled instead of completed: ${String(comment).trim()}. Review this dependency, then resume or cancel ${rid}.`;
      store.log.insert.run(rid, 'system', 'comment', detail);
      wake(ro, ownerOf(ro), detail, 'dependency cancelled');
    }
    if (to_status === 'pending_restart') {
      const n = store.order.getByStatus.all('pending_restart').length;
      notifier.send('waiting on a restart', `${n} order(s) merged and waiting for the next restart`).catch(() => {});
    }

    res.json({
      ...result.order,
      ...(result.autoResumed ? { autoResumed: result.autoResumed } : {}),
      ...(result.blockedSkipped ? { blockedSkipped: result.blockedSkipped } : {}),
      ...(result.commitMeta ? { commit_verify: result.commitMeta.report } : {}),
    });
  });

  const DELIVERY_SEALED = new Set(['pending_restart', 'closed', 'accepted']);

  router.post('/api/orders/:id/delivery', (req, res) => {
    const o = store.order.getById.get(req.params.id);
    if (!o) return res.status(404).json({ error: 'order not found' });
    const { actor, commit_hash, git_branch, note, force_reason } = req.body || {};
    const scoped = req.mousecrewAuth?.kind === 'scoped';
    const effectiveActor = scoped ? requestThreadActor(req, manager) : actor;
    if (!effectiveActor || !String(effectiveActor).trim()) {
      return res.status(scoped ? 403 : 400).json({ error: scoped ? '取不到调用身份' : '需要 actor' });
    }
    if (!commit_hash || !String(commit_hash).trim()) return res.status(400).json({ error: '需要 commit_hash' });
    if (!note || !String(note).trim()) return res.status(400).json({ error: '需要 note 说明为什么替换' });
    if (DELIVERY_SEALED.has(o.status)) {
      return res.status(409).json({
        error: `${o.id} 已经是 ${o.status}，过审后不能换交付物；要改请先退回再重新交审`,
      });
    }
    if (!orderWindow.enforce(req, res, o, 'delivery')) return undefined;
    if ((identity.isKnown(effectiveActor) || req.mousecrewAuth?.kind === 'device') && !identity.sameMouse(effectiveActor, o.assignee)) {
      return res.status(403).json({ error: `只有负责人（${o.assignee}）能刷新这张单的交付物` });
    }
    const blocked = auditFreeze.freezeBlocks(o);
    if (blocked) return res.status(409).json(blocked);

    const prepared = prepareDelivery(o, { commit_hash, git_branch });
    const problems = deliveryProblems(prepared);
    const forceReason = typeof force_reason === 'string' ? force_reason.trim() : '';
    if (problems.length && !forceReason) {
      return res.status(400).json({
        error: 'delivery_header', problems, hint: DELIVERY_REFRESH_HINT,
      });
    }
    const result = updateDelivery({
      id: o.id, prepared, actor: effectiveActor, note: String(note).trim(),
      forceReason: problems.length ? forceReason : '',
    });
    bus.emit('group:broadcast', { type: 'order_update', order_id: o.id, what: 'delivery' });
    res.json({
      ok: true,
      order: result.order,
      ...(result.commitMeta.report ? { commit_verify: result.commitMeta.report } : {}),
    });
  });

  // ---------- pause / resume ----------

  router.post('/api/orders/:id/pause', (req, res) => {
    const { actor, blocked_by, reason } = req.body || {};
    const result = hold.pauseOrder({ id: req.params.id, actor, blocked_by, reason, workspace,
      sourceWindowId: sourceWindowOf(req) });
    if (!result.ok) return res.status(result.status || 400).json(result.body || { error: result.error });
    hold.play(result.effects);
    res.json(result.order);
  });

  router.post('/api/orders/:id/resume', (req, res) => {
    const { actor } = req.body || {};
    const result = hold.resumeOrder({ id: req.params.id, actor });
    if (!result.ok) return res.status(result.status || 400).json(result.body || { error: result.error });
    hold.play(result.effects);
    res.json(result.order);
  });

  router.post('/api/orders/:id/unfreeze', (req, res) => {
    const o = store.order.getById.get(req.params.id);
    if (!o) return res.status(404).json({ error: 'order not found' });
    const { actor: requestedActor, reason } = req.body || {};
    if (!String(reason || '').trim()) return res.status(400).json({ error: 'unfreeze requires a reason' });
    if (o.status !== 'auditing') {
      return res.status(400).json({ error: `${o.id} is not in review` });
    }
    if (!orderWindow.enforce(req, res, o, 'unfreeze')) return undefined;
    const current = snapshot(o);
    const verdict = checkUnfreezeActor(identity, current, requestedActor, req.mousecrewAuth?.kind);
    if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error });
    const { actor } = verdict;

    const revision = o.audit_revision;
    const result = moveOrder(
      o.id,
      'in_progress',
      actor,
      `unfroze revision ${revision}: ${String(reason).trim()}`,
    );
    if (!result.ok) return res.status(result.status || 400).json(result.body || { error: result.error });
    card({
      order_id: o.id, title: o.title, from_status: o.status, to_status: 'in_progress',
      actor, assignee: result.order.assignee, comment: `unfroze revision ${revision}`,
    });
    const { reviewer } = rolesOf(current);
    // This reports a fact, not an action still owed. Once a revision is invalidated the
    // notice never becomes stale, so attaching owner-based wake freshness would drop it.
    sendNotice(
      result.order,
      reviewer,
      revision > 0
        ? `${o.id} review revision ${revision} was invalidated: ${String(reason).trim()}`
        : `${o.id} review without a frozen revision was withdrawn: ${String(reason).trim()}`,
      'review invalidated',
      null,
      null,
    );
    res.json({ ok: true, order: result.order, unfrozen_revision: revision });
  });

  // ---------- assignment ----------

  const TERMINAL = new Set(['closed', 'accepted']);

  router.post('/api/orders/:id/assign', (req, res) => {
    const { assignee, actor } = req.body || {};
    const o = store.order.getById.get(req.params.id);
    if (!o) return res.status(404).json({ error: 'order not found' });
    // Reassigning finished work rewrites who did it. The row would say one thing and the
    // timeline another, and the timeline is the part nobody re-reads.
    if (TERMINAL.has(o.status)) {
      return res.status(409).json({ error: `${o.id} is ${o.status}; reassigning finished work would rewrite who did it` });
    }
    const checked = assignment.validate(assignee, { repo: o.repo, thread: o.thread });
    if (checked.status) return res.status(checked.status).json(checked.body);
    const { target } = checked;
    store.order.setAssignee.run(target.id, o.id);
    store.log.insert.run(o.id, actor || 'unknown', 'assign', target.id);
    bus.emit('group:broadcast', { type: 'order_update', order_id: o.id, what: 'assignee' });
    res.json(store.order.getById.get(o.id));
  });

  // ---------- bulk close after a restart ----------

  router.post('/api/orders/restart-done', (req, res) => {
    const { actor, ids } = req.body || {};
    const kind = req.mousecrewAuth?.kind;
    if (ids !== undefined && (!Array.isArray(ids)
      || ids.some((id) => typeof id !== 'string' || !id.trim()))) {
      return res.status(400).json({ error: 'ids must be an array of non-empty order ids' });
    }

    const wanted = ids === undefined ? null : new Set(ids);
    const selected = wanted
      ? [...wanted].map((id) => store.order.getById.get(id)).filter(Boolean)
      : store.order.getByStatus.all('pending_restart');
    const result = require('../lib/order-restart-close').closeAfterRestart({
      selected, authorize: (order) => checkRestartActor(identity, snapshot(order), actor, kind),
      checkDeployment: makeDeploymentCheck(deployTrees), moveOrder, card,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json(result);
  });

  // ---------- logs ----------

  router.post('/api/orders/:id/logs', (req, res) => {
    const { agent_name, action, detail, to } = req.body || {};
    const order = store.order.getById.get(req.params.id);
    if (!order) return res.status(404).json({ error: 'order not found' });
    const result = writeOrderLog({
      store, order, identity, workspace, wake, sendNotice, dispatcher: dispatcherOf(order),
      agent_name, action, detail, to, humanAuth: isUserAuth(req.mousecrewAuth?.kind), sourceWindowId: sourceWindowOf(req),
    });
    if (!result.ok) return res.status(result.status).json(result.body);
    res.json(result);
  });

  return { router, wake };
}

module.exports = { createOrdersRouter };
