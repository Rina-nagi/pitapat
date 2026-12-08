// thread-ask-reads.js — the ask board's reads: the legacy whole-list read and
// the paged read, both filtering in SQL (state / space / archived / thread /
// project in WHERE, joined through threads). Split out of thread-asks.js for
// the length gate: the write side (open/reply/close, holds and effects) stays
// there; this file owns nothing but reading.

const { encodeCursor, decodeCursor } = require('./list-page');
const STATES = ['open', 'replied', 'closed'];

// SELECT without a LIMIT. A database whose threads migration failed has no
// space column: same rows answered by one scan filtered in JS, never a 500.
function createAskReads({ store }) {
  const db = store.db;
  const cache = new Map();
  const stmt = (sql) => {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  };
  const bad = (message, fields) => {
    const e = new Error(message);
    e.code = 'bad_request';
    if (fields) e.fields = fields;
    throw e;
  };
  const badCursor = (message) => {
    const e = new Error(message);
    e.code = 'invalid_cursor';
    throw e;
  };
  const marks = (xs) => xs.map(() => '?').join(', ');

  // → { states, spaceFilter, thread, project, id, key } after validation.
  // The space words are the legacy ones: absent/empty = public, all = all,
  // anything else answers an empty list (not an error — that is what the
  // JS-filtered read did and the shape must not move).
  function wordsOf({ state, project, thread, space, includeArchived, id } = {}) {
    const want = String(state ?? '').trim()
      ? String(state).split(',').map((x) => x.trim()).filter(Boolean)
      : ['open', 'replied'];
    const badState = want.find((x) => !STATES.includes(x));
    if (badState) bad(`state 只能是 ${STATES.join(' / ')}（逗号分开）：「${badState}」不认`);
    for (const [k, v] of [['thread', thread], ['project', project]]) {
      if (v !== undefined && typeof v !== 'string') bad(`${k} 只能给一个值`, [k]);
    }
    let one = null;
    if (id !== undefined) {
      if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) bad(`id 要是一个 ≥1 的整数，收到 ${JSON.stringify(id)}`, ['id']);
      one = Number(id);
    }
    const spaceFilter = space != null && String(space).trim() !== '' ? String(space).trim() : 'public';
    return {
      states: [...new Set(want)],
      spaceFilter, thread: thread || null, project: project || null,
      id: one, includeArchived: !!includeArchived,
      key: JSON.stringify([spaceFilter, !!includeArchived, thread || '', project || '']),
    };
  }

  const FROM = 'SELECT a.*, t.project AS t_project, t.space AS t_space, t.archived_at AS t_archived FROM thread_asks a JOIN threads t ON t.name = a.thread';
  function sqlConds(w, { statesInline = false } = {}) {
    const c = [], p = [];
    if (!statesInline) { c.push(`a.state IN (${marks(w.states)})`); p.push(...w.states); }
    if (w.spaceFilter === 'public') c.push(`+t.space = 'public'`);
    if (w.spaceFilter === 'all') { /* every space */ }
    if (!w.includeArchived) c.push('t.archived_at IS NULL');
    if (w.thread) { c.push('a.thread = ?'); p.push(w.thread); }
    if (w.project) { c.push('+t.project = ?'); p.push(w.project); }
    if (w.id !== null) { c.push('a.id = ?'); p.push(w.id); }
    return { c, p };
  }
  // The failed-migration database: no t.space. Everything filters in JS; the
  // scan is one statement. Old rows read as space public.
  function scanRows(w) {
    const rows = stmt('SELECT a.*, t.project AS t_project, t.archived_at AS t_archived FROM thread_asks a JOIN threads t ON t.name = a.thread ORDER BY a.asked_at, a.id').all();
    const spaceOf = (r) => r.t_space || 'public';
    return rows
      .filter((a) => w.states.includes(a.state))
      .filter((a) => w.spaceFilter === 'all' || (w.spaceFilter !== 'public' ? false : spaceOf(a) === 'public'))
      .filter((a) => w.includeArchived || !a.t_archived)
      .filter((a) => !w.thread || a.thread === w.thread)
      .filter((a) => !w.project || (a.t_project || '') === w.project)
      .filter((a) => w.id === null || a.id === w.id);
  }
  // Unknown space words answer an empty list. Recognized ones filter in SQL.
  function spaceRecognized(w) { return w.spaceFilter === 'public' || w.spaceFilter === 'all'; }
  const fmtRow = (fmt) => (a) => fmt(a, a.t_project || '');

  function listRows(w, fmt) {
    if (store.threadsMigrationFailed) return scanRows(w).map(fmtRow(fmt));
    if (!spaceRecognized(w)) return [];
    const { c, p } = sqlConds(w);
    return stmt(`${FROM} WHERE ${c.join(' AND ')} ORDER BY a.asked_at, a.id`).all(...p).map(fmtRow(fmt));
  }

  /** One page ⇒ { asks, nextCursor }, (asked_at, id) descending, per state a
   *  branch over the (state, asked_at, id) index — same derivation as the
   *  thread list: the union keeps the first limit+1 across states. */
  function listAsksPage({ state, project, thread, space, includeArchived, id, limit, cursor }, fmt) {
    if (id !== undefined) bad('id 不跟 limit / cursor 一起带（按 id 取就只有一件）', ['id']);
    const w = wordsOf({ state, project, thread, space, includeArchived });
    let size = 50;
    if (limit !== undefined) {
      if (typeof limit !== 'string' || !/^\d+$/.test(limit)) bad(`limit 要是一个非负整数（会夹到 1–200），收到 ${JSON.stringify(limit)}`, ['limit']);
      size = Math.min(200, Math.max(1, Number(limit)));
    }
    const key = JSON.stringify([[...w.states].sort(), w.key]);
    let after = null;
    if (cursor !== undefined) {
      const c = decodeCursor(cursor);
      if (!c || typeof c !== 'object' || Array.isArray(c) || c.k !== 'asks'
        || typeof c.s !== 'string' || typeof c.a !== 'string' || !Number.isInteger(c.i)) {
        badCursor('游标读不出（格式坏了，或者不是待拍板列表的游标）—— 不带 cursor 从第一页重新翻');
      }
      if (c.s !== key) badCursor('这个游标是别的筛法翻出来的 —— 换了筛法要从第一页重新翻（不带 cursor）');
      after = c;
    }
    const take = size + 1;
    let got;
    if (store.threadsMigrationFailed || !spaceRecognized(w)) {
      const all = store.threadsMigrationFailed ? scanRows(w) : [];
      const ordered = [...all].sort((x, y) => (x.asked_at === y.asked_at ? y.id - x.id : (x.asked_at < y.asked_at ? 1 : -1)));
      const start = after ? ordered.findIndex((r) => r.asked_at < after.a || (r.asked_at === after.a && r.id < after.i)) : 0;
      got = ordered.slice(start < 0 ? ordered.length : start, (start < 0 ? ordered.length : start) + take);
    } else {
      const tail = after ? ['(a.asked_at, a.id) < (?, ?)'] : [];
      const tailP = after ? [after.a, after.i] : [];
      const branches = w.states.map((st) => {
        const { c, p } = sqlConds(w, { statesInline: true });
        return {
          sql: `SELECT * FROM (${FROM} WHERE ${['a.state = ?', ...c, ...tail].join(' AND ')} ORDER BY a.asked_at DESC, a.id DESC LIMIT ?)`,
          params: [st, ...p, ...tailP, take],
        };
      });
      got = stmt(`${branches.map((b) => b.sql).join(' UNION ALL ')} ORDER BY asked_at DESC, id DESC LIMIT ?`)
        .all(...branches.flatMap((b) => b.params), take);
    }
    const page = got.slice(0, size);
    const last = page[page.length - 1];
    return {
      asks: page.map(fmtRow(fmt)),
      nextCursor: got.length > size ? encodeCursor({ k: 'asks', s: key, a: last.asked_at, i: last.id }) : null,
    };
  }

  return { wordsOf, listRows, listAsksPage };
}

module.exports = { createAskReads, STATES };
