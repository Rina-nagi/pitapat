// routes/threads.js — the thread API.
//
// One write path per kind of change, and each one consults the matching gate in
// lib/thread-rules.js. The gates are stated there so they can be unit-tested; they are
// called here so that removing a call turns a route test red rather than leaving a green
// suite in front of an open door.
//
// Two kinds of thread share these paths: public (discussing/building/done,
// main or branch) and private (idea/doing/done). Status moves only through the
// action doors — promote/demote for public, start/tick/close for private,
// finish for done — never through PATCH.

const express = require('express');
const {
  checkSet, checkLogIntent, checkFinish, checkArchive, checkPrevChain, checkWritable,
  HINTS, SPACES,
} = require('../lib/thread-rules');
const metadata = require('../lib/thread-metadata');
const { createThread } = require('../lib/thread-create');
const { createThreadActions } = require('../lib/thread-actions');
const { isCancelClose } = require('../lib/order-state-machine');
const { ensure: ensureMetadataSchema } = require('../lib/schema-metadata');
const { createMigrationGate } = require('../lib/thread-migration-gate');
const { requestThreadActor, threadAccess, threadCreateAccess, threadListAccess, visibilityScope } = require('../lib/thread-visibility');
const { createThreadReads } = require('../lib/thread-reads');
const { authenticatedAgent } = require('../lib/require-token');
function createThreadsRouter({ store, requireToken, projects, askFlow, planDone, manager }) {
  const asks = askFlow;
  ensureMetadataSchema(store.db);
  const actions = createThreadActions({ store, isCancelClose, projects, askFlow });
  const reads = createThreadReads({ store, isCancelClose, askFlow });
  const router = express.Router();
  router.use(requireToken);
  // After auth, the refused-rebuild write door: one answer for every thread
  // write while the old table is serving reads. Mounted under /api/threads —
  // routers are chained, an unscoped gate would swallow routers behind this one.
  router.use('/api/threads', createMigrationGate(store));

  const {
    detail, readPagingCursor, listRow, phaseOf,
  } = require('../lib/thread-detail-view').createThreadDetailView({ store, askFlow, isCancelClose });

  // One shape for the two caller errors the new reads raise: parameter words
  // answer { error, detail }, a bad or foreign cursor answers { code } — the
  // shape log_cursor has always used, one answer for every cursor.
  function readError(res, e) {
    if (e && e.code === 'invalid_cursor') { res.status(400).json({ code: 'invalid_cursor' }); return true; }
    if (e && e.code === 'bad_request') { res.status(400).json({ error: 'bad_request', detail: e.message }); return true; }
    return false;
  }

  const hasActiveOrder = (item) => metadata.hasActiveOrder(store, item.order_id, isCancelClose);

  function notFound(res) { res.status(404).json({ error: 'thread_not_found' }); return null; }
  function load(req, res) {
    const row = store.thread.get.get(req.params.name);
    return !row || threadAccess(req, manager, row) === 'hide' ? notFound(res) : row;
  }
  function allowWrite(req, res, row, options) {
    const access = threadAccess(req, manager, row, { write: true, ...options });
    if (access === 'hide') { notFound(res); return false; }
    if (access === 'forbid') { res.status(403).json({ error: 'forbidden' }); return false; }
    return true;
  }
  /** Load for a write: an archived thread is closed, not just out of the default list. */
  function loadWritable(req, res) {
    const row = load(req, res);
    if (!row || !allowWrite(req, res, row)) return null;
    const verdict = checkWritable(row);
    if (!verdict.ok) { refuse(res, verdict); return null; }
    return row;
  }

  /** Refusals carry the rule's own words — the caller is usually one command away. */
  function refuse(res, verdict) {
    return res.status(400).json({ error: verdict.error, detail: verdict.detail || undefined });
  }

  /** Action errors surface as 400 {error: code}; everything else is a real failure. */
  function runAction(res, row, fn, body) {
    try {
      const { hint } = fn(row, body || {});
      return res.json({ ok: true, data: detail(store.thread.get.get(row.name)), hint: hint ?? null });
    } catch (error) {
      if (error.code && typeof error.code === 'string' && /^[a-z_]+$/.test(error.code)) {
        return refuse(res, { error: error.code, detail: error.detail });
      }
      throw error;
    }
  }

  const isPrivate = (row) => (row.space || 'public') === 'private';
  const refusePrivate = (res, code) => refuse(res, { error: code });
  // ---------- read ----------

  // The list answers one of four reads —
  //   whole table (the old one, byte for byte), one page (limit / cursor),
  //   by name (thread=, repeatable), per-project counts (counts=project).
  //   Visibility is judged once here and handed down as a value; the reads
  //   below the door never see the request.
  const COUNTS_ONLY = new Set(['counts', 'space', 'archived']);
  router.get('/api/threads', (req, res) => {
    const space = req.query.space ?? 'public';
    if (!['public', 'private', 'all'].includes(space)) {
      return res.status(400).json({ error: 'bad_space', detail: 'space is one of: public, private, all' });
    }
    if (threadListAccess(req, manager, space).access === 'forbid') {
      return res.status(403).json({ error: 'forbidden' });
    }
    const visibility = visibilityScope(req, manager);
    const { owner, project, kind, parent, status, mapped, limit, cursor, counts, thread } = req.query;
    const filters = { owner, project, kind, parent, status, mapped };
    const base = { space, archived: req.query.archived, visibility };
    const paged = limit !== undefined || cursor !== undefined;
    try {
      if (counts !== undefined) {
        if (counts !== 'project') {
          return res.status(400).json({ error: 'bad_request', detail: `counts 只认 project，收到 ${JSON.stringify(counts)}` });
        }
        const extra = Object.keys(req.query).filter((k) => !COUNTS_ONLY.has(k));
        if (extra.length) {
          return res.status(400).json({ error: 'bad_request', detail: `counts=project 只认 space / archived，多了：${extra.join('、')}` });
        }
        return res.json({ counts: reads.threadCounts(base) });
      }
      if (thread !== undefined) {
        if (paged) return res.status(400).json({ error: 'bad_request', detail: 'thread=（按名字读）不跟 limit / cursor 一起带' });
        return res.json(reads.threadsByName({ names: thread, ...base, ...filters }));
      }
      if (paged) {
        return res.json(reads.listThreadsPage({ ...base, ...filters, limit, cursor }));
      }
      const rows = req.query.archived === 'all'
        ? store.thread.allWithArchived.all()
        : store.thread.all.all();
      const filtered = reads.filterRows(rows, { ...base, ...filters });
      return res.json(filtered.map((row) => ({
        ...listRow(row),
        goal_head: String(row.goal || '').slice(0, 60),
      })));
    } catch (e) {
      if (readError(res, e)) return undefined;
      throw e;
    }
  });

  router.get('/api/threads/:name', (req, res) => {
    const { part, paged, log_cursor: logCursorRaw, discussion_cursor: discussionCursorRaw } = req.query;
    const discussion = req.query.discussion === '1';
    const badParam = (detail) => res.status(400).json({ error: 'bad_request', detail });
    if (part !== undefined) {
      if (part !== 'plan') return badParam(`part 只认 plan，收到 ${JSON.stringify(part)}`);
      const extra = Object.keys(req.query).filter((k) => k !== 'part');
      if (extra.length) return badParam(`part=plan 只回计划，不带别的参数，多了：${extra.join('、')}`);
    }
    if (paged !== undefined && paged !== '1') return badParam(`paged 只认 1，收到 ${JSON.stringify(paged)}`);
    if (discussionCursorRaw !== undefined && !(paged === '1' && discussion)) {
      return badParam('discussion_cursor 要跟 discussion=1&paged=1 一起带');
    }
    const row = load(req, res);
    if (!row) return;
    if (part === 'plan') {
      const { plan, progress } = metadata.progress(store, row, isCancelClose);
      return res.json({ name: row.name, plan, progress });
    }
    const discussionCursor = readPagingCursor(res, discussionCursorRaw, row.name, 'discussing');
    if (discussionCursor === false) return undefined;
    const cursor = readPagingCursor(res, logCursorRaw, row.name, phaseOf(row));
    if (cursor !== false) {
      res.json(detail(row, { discussion, cursor, discussionCursor, paged: paged === '1' }));
    }
    return undefined;
  });

  // ---------- create ----------

  router.post('/api/threads', (req, res) => {
    const input = { ...(req.body || {}) };
    if (input.space === 'private' && req.mousecrewAuth?.kind === 'scoped') {
      input.owner = requestThreadActor(req, manager);
      if (!input.owner) return res.status(403).json({ error: 'forbidden' });
    }
    if (threadCreateAccess(req, manager, input) !== 'allow') return res.status(403).json({ error: 'forbidden' });
    const created = createThread({ store, config: projects, input });
    if (!created.ok) {
      return res.status(created.status).json({
        error: created.error,
        ...(created.detail ? { detail: created.detail } : {}),
      });
    }
    return res.json({ ok: true, data: detail(created.row), hint: created.hint ?? null });
  });

  // ---------- actions (the state doors) ----------

  for (const action of ['promote', 'demote', 'start', 'tick', 'close']) {
    router.post(`/api/threads/:name/${action}`, (req, res) => {
      const row = loadWritable(req, res);
      if (!row) return undefined;
      const fn = action === 'promote' ? actions.promote
        : action === 'demote' ? actions.demote
        : (r, b) => actions.privateAction(r, b, action);
      return runAction(res, row, fn, req.body);
    });
  }

  // ---------- set (gate 1) ----------

  const SETTERS = {
    owner: (n, v) => store.thread.setOwner.run(v, n),
    goal: (n, v) => store.thread.setGoal.run(v, n),
    next: (n, v) => store.thread.setNext.run(v, n),
    blocked_by: (n, v) => store.thread.setBlockedBy.run(v, n),
    needs_human: (n, v, who, origin) => askFlow ? askFlow.replacePending({ name: n, value: v, who, origin }) : store.thread.setNeedsHuman.run(v, n),
    prev: (n, v) => store.thread.setPrev.run(v || null, n),
    project: store.transaction((n, v) => {
      const row = store.thread.get.get(n);
      if (row.project !== v) metadata.setProject(store, row, v);
    }),
    map_item: (n, v) => metadata.setField(store, n, 'map_item', v),
    holder: (n, v) => metadata.setField(store, n, 'holder', v),
  };

  router.patch('/api/threads/:name', async (req, res, next) => {
    const row = loadWritable(req, res);
    if (!row) return undefined;
    let { field, value } = req.body || {};
    if (field === 'space' && !allowWrite(req, res, row, { changeSpace: true })) return undefined;
    if (field === 'owner' && isPrivate(row) && req.mousecrewAuth?.kind === 'scoped') value = requestThreadActor(req, manager);
    // This handler is async: an escaping throw is an unhandled rejection that
    // kills the whole process (a private thread's needs_human
    // refuse did exactly that). Coded errors are the write door's verdicts;
    // anything else goes to Express's 500 handler. One catch around the body,
    // not per statement (逐语句会漏).
    try {
    const verdict = checkSet(field, value);
    if (!verdict.ok) {
      // The one surviving status door: public done → building reopens the thread.
      if (verdict.error === 'status_has_own_door' && value === 'building'
          && !isPrivate(row) && row.status === 'done') {
        store.thread.reopen.run(row.name);
        return res.json({ ok: true, data: detail(store.thread.get.get(row.name)) });
      }
      return refuse(res, verdict);
    }
    if (field === 'space') {
      let result;
      try { result = actions.flipSpace(row, value); }
      catch (error) {
        if (error.code) return refuse(res, { error: error.code, detail: error.detail });
        throw error;
      }
      return res.json({ ok: true, data: detail(store.thread.get.get(row.name)), hint: result.hint });
    }
    if (field === 'prev') {
      const chained = checkPrevChain(row.name, value || null, (n) => store.thread.get.get(n));
      if (!chained.ok) return refuse(res, chained);
    }
    if (field === 'holder' && String(value).length > 64) return refuse(res, {
      error: 'bad_holder', detail: 'holder must be at most 64 characters',
    });
    if (field === 'project') {
      const error = metadata.validateProjectChange({ store, config: projects, row, project: value });
      if (error) return refuse(res, error);
    }
    if (field === 'map_item') {
      const error = metadata.validate({ store, config: projects, project: row.project,
        kind: row.kind, parent: row.parent, map_item: value });
      if (error) return refuse(res, error);
    }
    const translated = field === 'needs_human' && askFlow
      ? SETTERS[field](row.name, value, req.mousecrewAgent || req.mousecrewAuth?.agent,
        req.mousecrewOriginatingAgent || authenticatedAgent(req) || null)
      : SETTERS[field](row.name, value);
    if (translated?.effects) {
      await asks.runEffects(translated.effects).catch(() => {});
    }
    const hint = field === 'next' && isPrivate(row) ? HINTS.create_private : null;
    return res.json({ ok: true, data: detail(store.thread.get.get(row.name)), hint });
    } catch (error) {
      if (error.code && typeof error.code === 'string' && /^[a-z_]+$/.test(error.code)) {
        return refuse(res, { error: error.code, detail: error.detail });
      }
      return next(error);
    }
  });

  // ---------- plan ----------

  router.post('/api/threads/:name/plan', (req, res) => {
    const row = loadWritable(req, res);
    if (!row) return undefined;
    if (isPrivate(row)) return refusePrivate(res, 'private_no_plan');
    const items = Array.isArray(req.body?.items) ? req.body.items : null;
    if (!items) return res.status(400).json({ error: 'items_required', detail: 'items: [string, ...]' });
    try {
      store.transaction(() => actions.replacePlan(row, items))();
      store.thread.touch.run(row.name);
    } catch (error) {
      if (error.code) return refuse(res, { error: error.code, detail: error.detail });
      throw error;
    }
    return res.json({ ok: true, data: detail(store.thread.get.get(row.name)) });
  });

  // Ticking and un-ticking are the same operation with a different value, on purpose:
  // the plan is where we are now, not what we once believed. Un-ticking has to be as easy
  // as ticking or the plan drifts optimistic. The log is the part that cannot be revised.
  //
  // Ticking is sealed, though: a tick without evidence is a claim nobody can audit, so
  // the only way to check an item is POST /log {check, evidence} — which lands the log
  // line and the tick in one transaction.
  router.post('/api/threads/:name/plan/:idx/check', (req, res) => {
    return refuse(res, {
      error: 'use_log_check',
      detail: '勾走 POST /api/threads/:name/log 带 check 和 evidence',
    });
  });

  router.post('/api/threads/:name/plan/:idx/uncheck', (req, res) => {
    const row = loadWritable(req, res);
    if (!row) return undefined;
    if (isPrivate(row)) return refusePrivate(res, 'private_no_plan');
    const idx = Number(req.params.idx);
    if (!Number.isInteger(idx) || idx < 1) return res.status(400).json({ error: 'bad_index', detail: 'plan items are numbered from 1' });
    const item = store.threadPlan.get.get(row.name, idx);
    if (!item) return res.status(404).json({ error: 'plan_item_not_found' });
    if (hasActiveOrder(item)) {
      return refuse(res, { error: 'step_follows_order', detail: `这一项挂着 ${item.order_id}，跟着单走` });
    }
    store.threadPlan.setDone.run(0, row.name, idx);
    store.thread.touch.run(row.name);
    return res.json({ ok: true, data: detail(store.thread.get.get(row.name)) });
  });

  // ---------- log (gate 2) ----------

  router.post('/api/threads/:name/log', (req, res) => {
    const row = loadWritable(req, res);
    if (!row) return undefined;
    const body = req.body || {};
    const { who, what } = body;
    if (!who || !String(who).trim()) return res.status(400).json({ error: 'who_required' });
    if (!what || !String(what).trim()) return res.status(400).json({ error: 'what_required' });

    const verdict = checkLogIntent(body);
    if (!verdict.ok) return refuse(res, verdict);

    if (isPrivate(row)) {
      if (body.check !== undefined && body.check !== null) return refusePrivate(res, 'private_no_plan');
      if (body.plan !== undefined && body.plan !== null) return refusePrivate(res, 'private_no_plan');
    }

    const wasFull = (() => {
      const { progress } = metadata.progress(store, row, isCancelClose);
      return progress.total > 0 && progress.done === progress.total;
    })();

    // The log line and the plan change it describes land together or not at all —
    // the transaction is inside writeLog; a refusal throws before anything lands.
    let tickedIdx = null;
    try {
      ({ tickedIdx } = actions.writeLog(row, body));
    } catch (error) {
      if (error.code) return refuse(res, { error: error.code, detail: error.detail });
      throw error;
    }

    let hint = null;
    if (tickedIdx !== null) {
      const { progress } = metadata.progress(store, row, isCancelClose);
      // Only a building thread asks about finishing — a discussing one has not
      // been promoted yet (there is nothing to finish) and a done one is done.
      if (progress.total > 0 && progress.done === progress.total && !wasFull
          && row.status === 'building') {
        hint = row.kind === 'branch' ? HINTS.check_last_branch : HINTS.check_last_main;
      }
      planDone?.afterManualTick({ thread: row, wasFull, actor: who });
    }
    if (!isPrivate(row) && row.status === 'discussing') {
      hint = HINTS.log_discussing;
    }
    return res.json({ ok: true, data: detail(store.thread.get.get(row.name)), hint });
  });

  // ---------- finish (gate 4) ----------

  router.post('/api/threads/:name/finish', (req, res) => {
    const row = loadWritable(req, res);
    if (!row) return undefined;
    if (isPrivate(row)) return refuse(res, { error: 'bad_state' });
    const snapshot = req.body?.snapshot;
    const verdict = checkFinish(snapshot);
    if (!verdict.ok) return refuse(res, verdict);
    // Snapshot and status move in one statement so they cannot end up disagreeing.
    store.thread.finish.run(String(snapshot).trim(), row.name);
    const data = detail(store.thread.get.get(row.name));
    const open = data.plan.filter((item) => !item.done).length;
    return res.json({
      ok: true,
      data,
      // Reported, not enforced: a thread can legitimately finish with items left undone
      // (dropped, or handed to another thread). Refusing here would only produce ticks
      // added to get past the door, which is worse than an honest unticked item.
      open_plan_items: open,
    });
  });

  // ---------- archive (gate 5) ----------

  router.post('/api/threads/:name/archive', (req, res) => {
    const row = load(req, res);
    if (!row || !allowWrite(req, res, row)) return undefined;
    if (req.body?.undo) {
      store.thread.unarchive.run(row.name);
      return res.json({ ok: true, data: detail(store.thread.get.get(row.name)) });
    }
    const verdict = checkArchive(row, req.body?.why);
    if (!verdict.ok) return refuse(res, verdict);
    // Soft delete. The log is history; a thread being over does not make how it went away.
    store.thread.archive.run(row.name);
    return res.json({ ok: true, data: detail(store.thread.get.get(row.name)) });
  });

  return router;
}

module.exports = { createThreadsRouter };
