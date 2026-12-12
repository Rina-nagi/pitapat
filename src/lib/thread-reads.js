// thread-reads.js — the thread list's on-demand reads: filters in SQL, one
// page at a time, by name, per-project counts. The paged / by-name / counts
// reads share:
//
//   - scope and visibility as SQL conditions. Visibility (which private
//     threads this caller may see) is judged upstairs in thread-visibility.js
//     and handed in as a value: a read called WITHOUT one answers as if no
//     private thread is visible at all — the safe default is structural, not
//     a remembered argument.
//   - one list row shape for the paged and by-name reads, computed from ONE
//     batch of plan rows, order rows and unclosed asks per page (never one
//     query per line). The progress algorithm itself is the single copy in
//     thread-metadata.computeProgress.
//
// Index-driving uses a branch per state: every
// (kind, status) combination is its own UNION ALL branch ordered by
// (updated_at, name) so the planner walks an index instead of scanning rows
// it then discards. Column names get a unary + wherever they must NOT be an
// index-driving equality — which index to enter is this file's decision.
//
// A database whose threads migration failed has no space column and none of
// the paging indexes: the reads there fall back to one plain scan (correct,
// allowed to be slow, never a 500), and the statements involved prepare
// lazily so require-time and first-use stay alive.

const { pageLimit, encodeCursor, decodeCursor } = require('./list-page');
const { computeProgress } = require('./thread-metadata');

const { marks, andOf, filterConds, statusesIn, kindsIn, ALL_STATUSES } = require('./thread-reads-shared');
const { pageQuery } = require('./thread-reads-page-sql');

const PAGE_MAX = 200;
const NAMES_MAX = 50;

function bad(message, fields) {
  const e = new Error(message);
  e.code = 'bad_request';
  if (fields) e.fields = fields;
  return e;
}
function badCursor(message) {
  const e = new Error(message);
  e.code = 'invalid_cursor';
  return e;
}

/** The request's words, validated. Empty/absent = not asked. owner is repeatable (any match). */
function filtersOf({ project, unassigned, kind, parent, owner, status, mapped } = {}) {
  const one = (v, k) => {
    if (v === undefined || v === null || v === '') return '';
    if (typeof v !== 'string') throw bad(`${k} 只能给一个值`, [k]);
    return v;
  };
  const owners = [...new Set(owner === undefined ? [] : [].concat(owner))];
  if (owners.some((value) => typeof value !== 'string' || !value.trim())) throw bad('owner 不能是空的', ['owner']);
  if (status !== undefined && typeof status !== 'string') throw bad('status 只能给一个值（几个状态用逗号分开）', ['status']);
  const statuses = [...new Set(String(status ?? '').split(',').map((x) => x.trim()).filter(Boolean))];
  const badStatus = statuses.find((x) => !ALL_STATUSES.includes(x));
  if (badStatus) throw bad(`status 只认 ${ALL_STATUSES.join(' / ')}（逗号分开）：「${badStatus}」不认`, ['status']);
  if (mapped !== undefined && mapped !== '1' && mapped !== '0') {
    throw bad(`mapped 只认 1（挂了地图项）/ 0（没挂），收到 ${JSON.stringify(mapped)}`, ['mapped']);
  }
  if (unassigned !== undefined && unassigned !== '1') throw bad('unassigned 只认 1', ['unassigned']);
  if (unassigned !== undefined && project !== undefined) throw bad('unassigned 不跟 project 一起带', ['unassigned', 'project']);
  return {
    project: one(project, 'project'), unassigned: unassigned === '1', kind: one(kind, 'kind'), parent: one(parent, 'parent'),
    owners, statuses, mapped: mapped === '1' ? true : mapped === '0' ? false : null,
  };
}

/** space / archived as SQL pieces. Row shape in this schema: spaces public|private, archived_at null-or-timestamp. */
function scopeOf({ space, archived } = {}) {
  const sp = space == null || space === '' ? 'public' : String(space);
  const spaces = sp === 'all' ? null : [sp];
  return { space: sp, spaces, includeArchived: archived === 'all' };
}
function scopeConds(scope, { plus = false } = {}) {
  const c = [], p = [];
  const col = (x) => `${plus ? '+' : ''}${x}`;
  if (scope.spaces) { c.push(`${col('space')} IN (${marks(scope.spaces)})`); p.push(...scope.spaces); }
  if (!scope.includeArchived) c.push(`${col('archived_at')} IS NULL`);
  return { c, p };
}

/** Visibility as SQL pieces. Missing visibility ⇒ no private thread at all. */
function visibilityConds(visibility, { plus = false } = {}) {
  const col = (x) => `${plus ? '+' : ''}${x}`;
  if (!visibility || visibility.privateMode === 'none') return { c: [`${col('space')} != 'private'`], p: [] };
  if (visibility.privateMode === 'all') return { c: [], p: [] };
  if (!visibility.owner) return { c: [`${col('space')} != 'private'`], p: [] };
  return { c: [`(${col('space')} != 'private' OR ${col('owner')} = ?)`], p: [visibility.owner] };
}

// ── the migration-failed database ──
// No space column, no phase column, the five old status words, none of the
// paging indexes. The contract there is: correct rows, a 200, and permission
// to be slow — one scan, every word filtered in JS. Visibility is the same
// verdict as everywhere else: missing means no private threads.
function rowSpace(row) { return row.space || 'public'; }
function scanKeep(row, scope, f, visibility) {
  const space = rowSpace(row);
  if (scope.spaces && !scope.spaces.includes(space)) return false;
  if (!scope.includeArchived && row.archived_at != null) return false;
  if (space === 'private') {
    if (!visibility || visibility.privateMode === 'none') return false;
    if (visibility.privateMode === 'owner' && row.owner !== visibility.owner) return false;
  }
  if ((f.project || f.unassigned) && (row.project || '') !== f.project) return false;
  if (f.kind && (row.kind || '') !== f.kind) return false;
  if (f.parent && (row.parent || '') !== f.parent) return false;
  if (f.owners.length && !f.owners.includes(row.owner)) return false;
  if (f.statuses.length && !f.statuses.includes(row.status)) return false;
  if (f.mapped !== null && (row.map_item != null) !== f.mapped) return false;
  return true;
}
const scanSql = (archived) => `SELECT * FROM threads${archived ? '' : ' WHERE archived_at IS NULL'} ORDER BY updated_at DESC, name DESC`;

function createThreadReads({ store, isCancelClose, askFlow }) {
  const db = store.db;

  // Lazily prepared, cached per SQL text: the failure-path shapes are only
  // needed on a migrated-failed database, and preparing them there would throw.
  const cache = new Map();
  const stmt = (sql) => {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  };

  // ── one batch per page ──
  // plans: name → plan rows; orders: id → order row (only orders the page's
  // plan actually references); pend: name → the derived needs_human lines.
  function batchContext(rows) {
    const names = rows.map((r) => r.name);
    const json = JSON.stringify(names);
    const plans = new Map();
    if (names.length) {
      for (const p of stmt(`SELECT thread_name, idx, done, text, order_id FROM thread_plan
        WHERE thread_name IN (SELECT value FROM json_each(?)) ORDER BY thread_name, idx`).all(json)) {
        if (!plans.has(p.thread_name)) plans.set(p.thread_name, []);
        plans.get(p.thread_name).push({ idx: p.idx, done: p.done, text: p.text, order_id: p.order_id });
      }
    }
    const orderIds = [...new Set([].concat(...[...plans.values()].map((list) => list.map((p) => p.order_id).filter(Boolean))))];
    // one statement for every order the page references — a page of orders
    // never costs one query each
    const orders = new Map();
    if (orderIds.length) {
      for (const o of store.order.getByIds.all(JSON.stringify(orderIds))) orders.set(o.id, o);
      for (const id of orderIds) if (!orders.has(id)) orders.set(id, null);
    }
    const pend = new Map();
    if (askFlow && names.length) {
      const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_asks'`).get();
      if (exists) {
        for (const a of stmt(`SELECT thread, text FROM thread_asks
          WHERE thread IN (SELECT value FROM json_each(?)) AND state != 'closed' ORDER BY asked_at, id`).all(json)) {
          const line = pend.get(a.thread) || [];
          line.push(a.text);
          pend.set(a.thread, line);
        }
      }
    }
    const flatten = (text) => String(text).split(/\r?\n/).map((x) => x.trim()).filter(Boolean).join(' ');
    return {
      plans,
      orderOf: (id) => orders.get(id) ?? null,
      pendText: (name) => (pend.get(name) || []).map(flatten).join('\n'),
    };
  }

  // The row shape, exactly what the old list read emits per row (needs_human
  // present only when the ask board exists — same as the old read).
  function listRowOf(ctx, row) {
    const base = {
      ...row,
      space: row.space || 'public',
      project: row.project || '',
      kind: row.kind || '',
      parent: row.parent || '',
      map_item: row.map_item ?? '',
      holder: row.holder || '',
      design_doc: row.design_doc || '',
      settled: row.settled || '',
      archived: row.archived_at != null,
      progress: computeProgress(ctx.plans.get(row.name) || [], ctx.orderOf, isCancelClose).progress,
    };
    if (askFlow) base.needs_human = ctx.pendText(row.name);
    return { ...base, goal_head: String(row.goal || '').slice(0, 60) };
  }
  const rowsOf = (rows) => {
    const ctx = batchContext(rows);
    return rows.map((r) => listRowOf(ctx, r));
  };

  function sizeOf(limit) {
    if (limit === undefined) return 50;
    if (typeof limit !== 'string' || !/^\d+$/.test(limit)) {
      throw bad(`limit 要是一个非负整数（会夹到 1–${PAGE_MAX}），收到 ${JSON.stringify(limit)}`, ['limit']);
    }
    return pageLimit(limit);
  }

  /**
   * Paged list ⇒ { threads, nextCursor }, (updated_at, name) descending.
   * The cursor is bound to this exact filter set: replaying it under other
   * words is a caller error, not a silent continuation.
   */
  function listThreadsPage({ space, archived, owner, project, unassigned, kind, parent, status, mapped, limit, cursor, visibility } = {}) {
    const scope = scopeOf({ space, archived });
    const f = filtersOf({ project, unassigned, kind, parent, owner, status, mapped });
    const size = sizeOf(limit);
    const key = JSON.stringify([scope.space, scope.includeArchived, f.project, f.kind, f.parent,
      [...f.owners].sort(), [...f.statuses].sort(), f.mapped,
      visibility?.privateMode || 'none', visibility?.privateMode === 'owner' ? visibility.owner || '' : '',
      ...(f.unassigned ? ['unassigned'] : [])]);
    let after = null;
    if (cursor !== undefined) {
      const c = decodeCursor(cursor);
      if (!c || typeof c !== 'object' || Array.isArray(c) || c.k !== 'threads'
        || typeof c.s !== 'string' || typeof c.u !== 'string' || typeof c.t !== 'string') {
        throw badCursor('游标读不出（格式坏了，或者不是线程列表的游标）—— 不带 cursor 从第一页重新翻');
      }
      if (c.s !== key) throw badCursor('这个游标是别的筛法翻出来的 —— 换了筛法要从第一页重新翻（不带 cursor）');
      after = { u: c.u, t: c.t };
    }
    let got;
    if (store.threadsMigrationFailed) {
      const kept = stmt(scanSql(scope.includeArchived)).all()
        .filter((r) => scanKeep(r, scope, f, visibility));
      const start = after ? kept.findIndex((r) => r.updated_at < after.u
        || (r.updated_at === after.u && r.name < after.t)) : 0;
      got = kept.slice(start < 0 ? kept.length : start, (start < 0 ? kept.length : start) + size + 1);
    } else {
      const query = pageQuery({ scope, f, visibility, after, size });
      got = query ? stmt(query.sql).all(...query.params) : [];
    }
    const page = got.slice(0, size);
    const last = page[page.length - 1];
    return {
      threads: rowsOf(page),
      nextCursor: got.length > size ? encodeCursor({ k: 'threads', s: key, u: last.updated_at, t: last.name }) : null,
    };
  }

  /**
   * By-name read ⇒ { threads }: of the given names, the ones that exist and
   * pass scope/filters/visibility, in the order given. Primary-key lookup.
   */
  function threadsByName({ names, space, archived, owner, project, unassigned, kind, parent, status, mapped, visibility } = {}) {
    const list = [].concat(names).map((x) => String(x ?? ''));
    if (list.some((x) => !x.trim())) throw bad('thread 不能是空的', ['thread']);
    const uniq = [...new Set(list)];
    if (uniq.length > NAMES_MAX) throw bad(`thread 去重后 ${uniq.length} 个，一次最多 ${NAMES_MAX} 个 —— 分批取`, ['thread']);
    const scope = scopeOf({ space, archived });
    const s = scopeConds(scope, { plus: true });
    const f = filtersOf({ project, unassigned, kind, parent, owner, status, mapped });
    const w = filterConds(f);
    const v = visibilityConds(visibility, { plus: true });
    if (!uniq.length) return { threads: [] };
    let rows;
    if (store.threadsMigrationFailed) {
      rows = stmt(scanSql(true)).all().filter((r) => scanKeep(r, scope, f, visibility));
    } else {
      rows = stmt(`SELECT * FROM threads WHERE name IN (SELECT value FROM json_each(?))
        AND ${andOf([...s.c, ...w.c, ...v.c])}`).all(JSON.stringify(uniq), ...s.p, ...w.p, ...v.p);
    }
    const byName = new Map(rows.map((r) => [r.name, r]));
    return { threads: rowsOf(uniq.filter((n) => byName.has(n)).map((n) => byName.get(n))) };
  }

  /**
   * Per-project counts ⇒ [{ project, lines, discussing_main, building }].
   * Reads only index entries (covering index), never plans, asks or orders.
   */
  function threadCounts({ space, archived, visibility } = {}) {
    const scope = scopeOf({ space, archived });
    if (store.threadsMigrationFailed) {
      const rows = stmt(scanSql(scope.includeArchived)).all()
        .filter((r) => scanKeep(r, scope, { project: '', kind: '', parent: '', owners: [], statuses: [], mapped: null }, visibility));
      const acc = new Map();
      for (const r of rows) {
        const key = r.project || '';
        if (!acc.has(key)) acc.set(key, { project: key, lines: 0, discussing_main: 0, building: 0 });
        const a = acc.get(key);
        a.lines += 1;
        if ((r.kind || 'main') === 'main' && r.status === 'discussing') a.discussing_main += 1;
        if (r.status === 'building') a.building += 1;
      }
      return [...acc.values()].sort((x, y) => x.project.localeCompare(y.project));
    }
    const spaces = (scope.spaces || ['public', 'private']).filter((sp) => {
      if (!visibility || visibility.privateMode === 'none') return sp !== 'private';
      if (visibility.privateMode === 'owner') return sp !== 'private' || !!visibility.owner;
      return true;
    });
    if (!spaces.length) return [];
    const arch = scope.includeArchived ? [] : ['archived_at IS NULL'];
    const v = visibilityConds(visibility, { plus: true });
    const built = countsSql(spaces, arch, v);
    return stmt(built.sql).all(...built.params);
  }

  // counts as (sql, params): the statement text is exposed so the scale test
  // EXPLAINs the exact production shape. space is a real equality — the
  // covering counts index starts with it.
  function countsSql(spaces, arch, v) {
    return {
      sql: `SELECT project,
        COUNT(*) AS lines,
        SUM(kind = 'main' AND status = 'discussing') AS discussing_main,
        SUM(status = 'building') AS building
      FROM threads WHERE ${andOf([`space IN (${marks(spaces)})`, ...arch, ...v.c])}
      GROUP BY project ORDER BY project`,
      params: [...spaces, ...v.p],
    };
  }

  // The paged read's SQL and binds, exposed for the scale measurements in
  // test/thread-reads-scale.test.js — same statement objects the production
  // path prepares, never a second copy.
  const sqlForPage = (args) => {
    const scope = scopeOf(args);
    const f = filtersOf(args);
    const size = sizeOf(args.limit);
    return pageQuery({ scope, f, visibility: args.visibility, after: args.after || null, size });
  };

  const sqlForCounts = (args) => {
    const scope = scopeOf(args);
    if (store.threadsMigrationFailed) return null;
    const spaces = (scope.spaces || ['public', 'private']).filter((sp) => {
      if (!args.visibility || args.visibility.privateMode === 'none') return sp !== 'private';
      if (args.visibility.privateMode === 'owner') return sp !== 'private' || !!args.visibility.owner;
      return true;
    });
    if (!spaces.length) return null;
    return countsSql(spaces, scope.includeArchived ? [] : ['archived_at IS NULL'], visibilityConds(args.visibility, { plus: true }));
  };

  function filterRows(rows, args) {
    const scope = scopeOf(args);
    const f = filtersOf(args);
    return rows.filter((row) => scanKeep(row, scope, f, args.visibility));
  }

  return { listThreadsPage, threadsByName, threadCounts, rowsOf, listRowOf, batchContext, filtersOf, filterRows, sqlForPage, sqlForCounts, scanSql };
}

module.exports = { createThreadReads, PAGE_MAX, NAMES_MAX };
