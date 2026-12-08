// thread-actions.js — the five state doors plus the space flip. Every action is
// one transaction: status moves first, then the log line, so the line's phase
// stamps the status it arrived at, not the one it left.
//
// These functions refuse by throwing { code, status } — the route translates
// that into a 400 with the same code word the caller can act on.

const { SPACE_FLIP, HINTS, mergePlan } = require('./thread-rules');
const metadata = require('./thread-metadata');
const { known } = require('./project-validation');

function refuse(code, detail) {
  const e = new Error(detail || code);
  e.code = code;
  e.detail = detail;
  throw e;
}

function text(v) {
  return String(v ?? '').trim();
}

function createThreadActions({ store, isCancelClose, projects, askFlow = null }) {
  const db = store.db;
  const log = (name, who, what) => store.threadLog.insert.run(name, who, what);
  const touch = (name) => store.thread.touch.run(name);

  // Prepares are lazy: after a refused migration the old table (no design_doc,
  // no settled) is still serving, and an eager prepare would keep build() from
  // standing at all — the failure path must stay up enough to read.
  const lazy = (sql) => {
    let stmt = null;
    return {
      run(...args) {
        if (!stmt) stmt = db.prepare(sql);
        return stmt.run(...args);
      },
    };
  };

  const setBuilding = lazy(
    `UPDATE threads SET status = 'building', design_doc = ?, settled = ?, next = ?,
       project = ?, map_item = ?, updated_at = datetime('now') WHERE name = ?`);
  const setDiscussing = lazy(
    `UPDATE threads SET status = 'discussing', next = ?, settled = '', updated_at = datetime('now') WHERE name = ?`);
  const setStatus = lazy(
    `UPDATE threads SET status = ?, updated_at = datetime('now') WHERE name = ?`);
  const flip = lazy(
    `UPDATE threads SET space = ?, status = ?, kind = ?, updated_at = datetime('now') WHERE name = ?`);

  /**
   * Replace a plan wholesale in one transaction — ticks carried by text,
   * order links re-attached to the items that kept their text. Used by both
   * POST /plan and POST /log {plan}. Refusals throw {code}.
   */
  function replacePlan(row, texts) {
    const old = metadata.planRows(store, row.name);
    const missing = old.find((p) => metadata.hasActiveOrder(store, p.order_id, isCancelClose)
      && !texts.some((t) => String(t).trim() === p.text));
    if (missing) {
      refuse('plan_order_item_required', `计划项挂着 ${missing.order_id}，先作废它再删除或改字`);
    }
    const merged = mergePlan(old, texts);
    if (!merged.length) refuse('plan_empty');
    const textsSeen = new Set();
    for (const it of merged) {
      if (textsSeen.has(it.text)) refuse('plan_duplicate', it.text);
      textsSeen.add(it.text);
    }
    store.threadPlan.clear.run(row.name);
    for (const it of merged) {
      const previous = old.find((p) => p.text === it.text);
      store.threadPlan.insert.run(row.name, it.idx, it.done, it.text);
      if (previous?.order_id) metadata.setOrder(store, previous.order_id, row.name, it.idx);
    }
  }

  /**
   * POST /log: the log line and the plan change it describes land together or
   * not at all. A tick carries evidence in the text and refuses items that
   * follow an order. Returns { tickedIdx } for the caller's plan-done check.
   */
  const writeLog = store.transaction((row, body) => {
    const who = reqWho(body);
    // Evidence belongs to a tick: without a check it is a claim nobody can
    // file, so the server refuses it outright.
    const evidenceGiven = body.evidence !== undefined && body.evidence !== null;
    const checkGiven = body.check !== undefined && body.check !== null;
    if (evidenceGiven && !checkGiven) {
      refuse('bad_request', 'evidence 只跟 check 一起给');
    }
    const evidence = evidenceGiven ? String(body.evidence).trim() : '';
    let tickedIdx = null;
    if (checkGiven) {
      const idx = Number(body.check);
      const item = store.threadPlan.get.get(row.name, idx);
      if (!item) refuse('plan_item_not_found');
      if (metadata.hasActiveOrder(store, item.order_id, isCancelClose)) {
        refuse('step_follows_order', `这一项挂着 ${item.order_id}，跟着单走`);
      }
      if (!evidence) refuse('need_evidence', '手勾要带证据：commit、路径、或她的原话');
      store.threadPlan.setDone.run(1, row.name, idx);
      tickedIdx = idx;
    } else if (body.plan !== undefined && body.plan !== null) {
      const texts = Array.isArray(body.plan) ? body.plan : String(body.plan).split('\n');
      replacePlan(row, texts);
    }
    const line = evidence ? `${String(body.what)}（证据：${evidence}）` : String(body.what);
    log(row.name, who, line);
    touch(row.name);
    return { tickedIdx };
  });

  const reqWho = (body) => {
    const w = text(body.who);
    if (!w) refuse('bad_request', 'who 不能为空');
    return w;
  };

  const branchesOf = (name) => db.prepare(
    `SELECT name FROM threads WHERE parent = ? AND archived_at IS NULL AND kind = 'branch'`).all(name);
  const planHasItems = (name) => db.prepare(
    `SELECT COUNT(*) AS n FROM thread_plan WHERE thread_name = ?`).get(name).n > 0;
  const planHasActiveOrder = (name) => metadata.planRows(store, name)
    .some((p) => metadata.hasActiveOrder(store, p.order_id, isCancelClose));
  const hasOpenAsks = (name) =>
    !!(askFlow && askFlow.unclosedAsks(name).length);

  /** discussing → building. Design = design_doc, or project + map_item. */
  const promote = store.transaction((row, body) => {
    if (row.space !== 'public' || row.kind !== 'main' || row.status !== 'discussing') {
      refuse('bad_state');
    }
    const who = reqWho(body);
    const designDoc = text(body.design_doc);
    const projectGiven = body.project !== undefined && text(body.project) !== '';
    const project = projectGiven ? text(body.project) : row.project;
    const itemGiven = body.map_item !== undefined && body.map_item !== null && body.map_item !== '';
    const mapItem = itemGiven ? Number(body.map_item) : row.map_item;
    if (!text(project)) refuse('need_project', metadata.projectRequiredDetail(projects));
    if (!designDoc && !(projectGiven && itemGiven)) refuse('need_design');
    const items = Array.isArray(body.plan_items) ? body.plan_items
      : typeof body.plan_items === 'string' ? body.plan_items.split('\n') : null;
    if (!items && !planHasItems(row.name)) refuse('need_plan');
    if (projectGiven && !known(projects, project)) refuse('bad_project', 'project must exist');
    if (mapItem != null) {
      const item = db.prepare('SELECT project FROM map_items WHERE id = ?').get(Number(mapItem));
      if (!item || item.project !== project) {
        refuse('bad_map_item', 'map item must belong to the thread project');
      }
    }
    const next = body.next !== undefined ? text(body.next) : '';
    // Status first, then the line — its phase reads 'building'.
    setBuilding.run(designDoc || row.design_doc, row.next, next,
      String(project || ''), mapItem ?? null, row.name);
    // An explicit project re-points every branch under the main — archived
    // included, matching the server. The branches' map_item is dropped, since
    // it belonged to the old project's map.
    if (projectGiven) metadata.setProject(store, row, project);
    if (items) {
      const old = metadata.planRows(store, row.name);
      const missing = old.find((p) => metadata.hasActiveOrder(store, p.order_id, isCancelClose)
        && !items.some((t) => String(t).trim() === p.text));
      if (missing) {
        refuse('plan_order_item_required', `计划项挂着 ${missing.order_id}，先作废它再删除或改字`);
      }
      const merged = mergePlan(old, items);
      if (!merged.length) refuse('need_plan');
      const textsSeen = new Set();
      for (const it of merged) {
        if (textsSeen.has(it.text)) refuse('plan_duplicate', it.text);
        textsSeen.add(it.text);
      }
      store.threadPlan.clear.run(row.name);
      for (const it of merged) {
        const previous = old.find((p) => p.text === it.text);
        store.threadPlan.insert.run(row.name, it.idx, it.done, it.text);
        if (previous?.order_id) metadata.setOrder(store, previous.order_id, row.name, it.idx);
      }
    }
    const how = [designDoc && `方案 ${designDoc}`, projectGiven && `项目 ${project}`,
      itemGiven && `地图项 #${mapItem}`].filter(Boolean).join('，');
    log(row.name, who, `升格为施工中：${how}`);
    touch(row.name);
    return { hint: HINTS.promote };
  });

  /** building | done → discussing. The settled discussion-next comes back
   * and settled is cleared — it has served its purpose. */
  const demote = store.transaction((row, body) => {
    if (row.space !== 'public' || row.kind !== 'main'
        || (row.status !== 'building' && row.status !== 'done')) {
      refuse('bad_state');
    }
    const who = reqWho(body);
    const why = text(body.why);
    if (!why) refuse('need_why');
    const next = row.settled || row.next;
    setDiscussing.run(next, row.name);
    log(row.name, who, `退回讨论中：${why}`);
    touch(row.name);
    return { hint: HINTS.demote };
  });

  const privateAction = store.transaction((row, body, action) => {
    if (row.space !== 'private') refuse('bad_state');
    const who = reqWho(body);
    if (action === 'start') {
      if (row.status !== 'idea') refuse('bad_state');
      setStatus.run('doing', row.name);
      log(row.name, who, `开始做：${text(row.next)}`);
      touch(row.name);
      return { hint: null };
    }
    if (action === 'tick') {
      if (row.status !== 'idea' && row.status !== 'doing') refuse('bad_state');
      if (!text(row.next)) refuse('no_next_step');
      const note = text(body.note);
      setStatus.run('doing', row.name);
      log(row.name, who, `做完：${text(row.next)}${note ? `（${note}）` : ''}`);
      db.prepare(`UPDATE threads SET next = '', updated_at = datetime('now') WHERE name = ?`).run(row.name);
      return { hint: HINTS.tick_private };
    }
    if (action === 'close') {
      if (row.status !== 'idea' && row.status !== 'doing') refuse('bad_state');
      const note = text(body.note);
      setStatus.run('done', row.name);
      log(row.name, who, note ? `标完成：${note}` : '标完成');
      touch(row.name);
      return { hint: HINTS.close_private };
    }
    refuse('bad_state');
  });

  /**
   * PATCH field='space'. Status and kind flip in the same UPDATE — the table
   * CHECK refuses a halfway state, so there is no partial transition.
   */
  const flipSpace = store.transaction((row, value) => {
    const target = String(value);
    // A finished private thread refuses every flip — flipping onto its own
    // word included (contract: PATCH space on a done private thread is always
    // bad_state).
    if (row.space === 'private' && row.status === 'done') refuse('bad_state');
    // Flipping to the space the thread is already in changes nothing — the
    // server returns the row untouched, so we do the same.
    if (target === row.space) return { hint: null };
    if (target === 'private') {
      // Out of the public surface: a branch follows its main (cannot flip on
      // its own), a main with live branches cannot leave them behind, and
      // anything the private world does not carry is refused — project,
      // map item, plan rows, live order links, open asks.
      if (row.kind === 'branch') refuse('bad_state', '分支跟着主线走');
      if (branchesOf(row.name).length) refuse('bad_state', '主线下面还有没归档的分支');
      if (text(row.project) || row.map_item != null) refuse('bad_state', '带着项目或地图项的线翻不出去');
      if (planHasItems(row.name)) refuse('bad_state');
      if (hasOpenAsks(row.name)) refuse('bad_state', '还有没收的待拍板');
      flip.run('private', SPACE_FLIP.to_private.status[row.status] || 'idea', '', row.name);
    } else {
      if (text(row.project) || row.map_item != null) refuse('bad_state');
      if (planHasActiveOrder(row.name)) refuse('bad_state');
      flip.run('public', SPACE_FLIP.to_public.status[row.status] || 'discussing', 'main', row.name);
      touch(row.name);
      return { hint: HINTS.public_needs_project };
    }
    touch(row.name);
    return { hint: null };
  });

  return { promote, demote, privateAction, flipSpace, replacePlan, writeLog };
}

module.exports = { createThreadActions };
