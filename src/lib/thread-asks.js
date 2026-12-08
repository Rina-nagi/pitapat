// thread-asks.js — the "pending her decision" board, one row per ask (generic/
// local build; endpoint paths and the ask shape are the shared contract, same as
// the server half, so the mouse-side tools don't fork).
//
// `threads.needs_human` used to be one free-text column: no asker, no timestamp, no
// state. This table is the only source of truth — the column reads as a derived
// join of unclosed asks (oneLine per row, in asked_at order) and is emptied by the
// one-time migration below.
// State: open (waiting on her) → replied (she answered, waits for a mouse to close)
// → closed. open can close directly.
//
// 🔒 Only depends on `store`, injected helpers, ask-dm, identity and thread-side-window,
//   ⛔ never requires routes — same one-direction rule as map-items.
// 🔑 Every write endpoint = ONE transaction: ask row + thread log line + the
//   order's pause/resume land together or not at all. Effects ({type:'dm'|'card'|
//   'wake'|'push'}) are computed inside but only played AFTER commit — notifying before
//   commit wakes someone to look at a state that rolled back.
//
// The injected main-agent owner reads its setting and the live roster every time.

const { oneLine, askDmText, deliverAskDm } = require('./ask-dm');
const { selectMouseWindow } = require('./mouse-window-target');
const { threadSideWindow } = require('./thread-side-window');
const { uncollectedWindows } = require('./uncollected-windows');

const { STATES } = require('./thread-ask-reads');
const TEXT_MAX = 2000;
const REPLY_MAX = 4000;
const HOLDER_MAX = 64;
const PUSH_TEXT_MAX = 80;

// Local-ISO timestamp to the second, with zone. ⛔ toISOString(): UTC, not her clock.
function isoLocal(d = new Date()) {
  const p = (n) => String(Math.abs(n)).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const tz = `${off >= 0 ? '+' : '-'}${p(Math.trunc(off / 60))}:${p(off % 60)}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${tz}`;
}

function headOf(text, max) {
  const line = String(text).split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
  return line.length > max ? line.slice(0, max) + '…' : line;
}

function fmtAsk(r, project) {
  return {
    id: r.id, thread: r.thread, project: project || '', text: r.text,
    asked_by: r.asked_by, asked_at: r.asked_at, asked_at_estimated: !!r.asked_at_estimated,
    order_id: r.order_id || null, state: r.state,
    reply: r.reply_at ? { to: r.reply_to, cc: JSON.parse(r.reply_cc || '[]'), text: r.reply_text, at: r.reply_at } : null,
    closed: r.closed_at ? { by: r.closed_by, decision: r.closed_decision, at: r.closed_at } : null,
  };
}

function fmtAskWithAsker(r, project, roster, manager, displayOf) {
  const windows = roster().filter((a) => a.id === r.asked_by || a.workspace === r.asked_by
    || a.workspaceIdentity?.id === r.asked_by);
  const window = threadSideWindow(windows, r.thread) || selectMouseWindow(windows, manager);
  return { ...fmtAsk(r, project), asker: { window: window?.id || null, name: displayOf(r.asked_by) }, can_dismiss: true };
}

// One SELECT for every unclosed-asks read — a second one would drift. Statements
// bind to the DatabaseSync they came from, so the WeakMap caches one per open db.
const unclosedStmtByDb = new WeakMap();
function unclosedRows(db, threadName) {
  let stmt = unclosedStmtByDb.get(db);
  if (!stmt) {
    stmt = db.prepare(`SELECT * FROM thread_asks WHERE thread = ? AND state != 'closed' ORDER BY asked_at, id`);
    unclosedStmtByDb.set(db, stmt);
  }
  return stmt.all(threadName);
}

// The existing "one thread's unclosed asks" read, exposed for callers that hold
// a store but not this instance. A database whose ask board was never stood up
// has no asks — same answer as an empty board, no throw on a missing table.
function unclosedAsksOf(store, threadName) {
  const db = store?.db;
  if (!db) return [];
  const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_asks'`).get();
  if (!exists) return [];
  const row = store.thread.get.get(threadName);
  return unclosedRows(db, threadName).map((a) => fmtAsk(a, row?.project || ''));
}

// pause_reason written when an ask holds an order. closeAskRow uses the same
// string to tell "still held by THIS ask" from "someone paused it for another
// reason" (contract: resume only in the first case).
const holdReasonOf = (text) => `等拍板：${headOf(text, 60)}`;

// ── the list reads, one layer for both callers ──
// The whole-table legacy read and the paged read share ONE
// WHERE builder — the words (state / space / archived / thread / project / id)
// are validated once, filtered in SQL once, and the legacy read is the same
const { createAskReads } = require('./thread-ask-reads');

function createThreadAsks({ store, hold, roster = () => [], manager = null, mainAgent, identity, dispatcher = null, say = () => {}, phonePush = null }) {
  const db = store.db;
  const displayOf = (id) => identity?.displayNameOf ? identity.displayNameOf(id) : id;
  const reads = createAskReads({ store });

  db.exec(`
    CREATE TABLE IF NOT EXISTS thread_asks (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      thread      TEXT    NOT NULL REFERENCES threads(name) ON DELETE CASCADE ON UPDATE CASCADE,
      -- the question as asked — ⛔ not flattened here; oneLine() flattens at read.
      text        TEXT    NOT NULL CHECK (length(trim(text)) > 0),
      -- who asked: the token's window id (bodyIdentity 'who' stamps it) — never
      -- trusted from the body (contract §3).
      asked_by    TEXT    NOT NULL CHECK (length(trim(asked_by)) > 0),
      asked_at    TEXT    NOT NULL,
      -- 1 = migrated from the old needs_human column: the real timestamp was never
      -- recorded, asked_at is the thread's updated_at day at 00:00 (contract §6).
      asked_at_estimated INTEGER NOT NULL DEFAULT 0 CHECK (asked_at_estimated IN (0,1)),
      order_id    TEXT    REFERENCES work_orders(id),
      state       TEXT    NOT NULL DEFAULT 'open' CHECK (state IN ('open','replied','closed')),
      -- her latest reply; every reply is also a thread_log line. reply_cc is JSON.
      reply_to    TEXT,
      reply_cc    TEXT,
      reply_text  TEXT,
      reply_at    TEXT,
      closed_by       TEXT,
      closed_decision TEXT,
      closed_at       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_thread_asks_thread ON thread_asks(thread, state);
    -- the paged list read walks (state, asked_at, id); it belongs with the
    -- table because db.js runs before this table exists.
    CREATE INDEX IF NOT EXISTS idx_thread_asks_state ON thread_asks(state, asked_at, id);
  `);

  // §6: fold every non-empty needs_human column into open asks, once. The column is
  // emptied after the move and nothing writes it anymore (the PATCH goes through
  // replaceNeedsHuman), so a re-run finds zero rows — that IS the "only once" guard.
  const migrateNeedsHuman = store.transaction(() => {
    const rows = db.prepare(`SELECT name, owner, updated_at, needs_human, archived_at FROM threads WHERE needs_human != ''`).all();
    const ins = db.prepare(`INSERT INTO thread_asks (thread, text, asked_by, asked_at, asked_at_estimated, order_id)
                            VALUES (?, ?, ?, ?, 1, NULL)`);
    const clear = db.prepare(`UPDATE threads SET needs_human = '' WHERE name = ?`);
    for (const r of rows) {
      const day = String(r.updated_at || '').slice(0, 10) || '1970-01-01';
      for (const line of String(r.needs_human).split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
        ins.run(r.name, line, r.owner || 'unknown', `${day}T00:00:00+00:00`);
      }
      clear.run(r.name);
    }
    return rows.length;
  });
  migrateNeedsHuman();

  const S = {
    one:       db.prepare(`SELECT * FROM thread_asks WHERE id = ?`),
    ins:       db.prepare(`INSERT INTO thread_asks (thread, text, asked_by, asked_at, asked_at_estimated, order_id)
                           VALUES (@thread, @text, @asked_by, @asked_at, @estimated, @order_id)`),
    all:       db.prepare(`SELECT * FROM thread_asks ORDER BY asked_at, id`),
    reply:     db.prepare(`UPDATE thread_asks SET state = 'replied', reply_to = ?, reply_cc = ?, reply_text = ?, reply_at = ? WHERE id = ?`),
    close:     db.prepare(`UPDATE thread_asks SET state = 'closed', closed_by = ?, closed_decision = ?, closed_at = ? WHERE id = ?`),
    // Lazily prepared: on a database whose threads migration failed, `space`
    // does not exist and this SELECT cannot compile — deferring keeps the
    // server bootable; asking still fails at the point of use.
    threads:   (() => { let s; return { all: (...a) => (s ??= db.prepare(`SELECT name, project, owner, needs_human, archived_at, space FROM threads`)).all(...a) }; })(),
  };

  const bad = (detail, code = 'bad_request') => { const e = new Error(detail); e.code = code; throw e; };

  const fmt = (a, project) => fmtAskWithAsker(a, project, roster, manager, displayOf);

  const get = (id) => {
    const n = Number(id);
    return Number.isInteger(n) && n >= 1 ? (S.one.get(n) || null) : null;
  };
  const threadRow = (name) => store.thread.get.get(name);
  const projectOf = (row) => row?.project || '';

  // The derived needs_human line: unclosed asks, oldest first, one line each.
  const pendingText = (threadName) => unclosedRows(db, threadName).map((a) => oneLine(a.text)).join('\n');
  const unclosedAsks = (threadName) => {
    const row = threadRow(threadName);
    return unclosedRows(db, threadName).map((a) => fmt(a, projectOf(row)));
  };

  const whereOf = (row) => `${projectOf(row) || '没归类'} · ${row.name}`;
  const logLine = (row, who, what) => { store.threadLog.insert.run(row.name, who, what); };

  // The reply check reads the whole roster and the recipients list only its
  // uncollected part, so a reply to a collected side window still passes (the
  // dialog adds the asker itself). roster() is read live on every call.
  const recipients = () => uncollectedWindows(roster()).map((a) => ({ id: a.id, name: a.displayName || a.id }));
  const windowExists = (id) => roster().some((a) => a.id === id);

  function textOf(v, field, max) {
    const t = String(v ?? '').trim();
    if (!t) bad(`${field} 不能为空`);
    if (t.length > max) bad(`${field} 超过 ${max} 字`);
    return t;
  }

  // Open one ask (shared by the ask endpoint and the legacy-PATCH translator).
  // `origin` = the window that actually initiated this question (what
  // require-token keeps in req.mousecrewOriginatingAgent): the crew tools sign
  // thread_* calls with the workspace identity, so `who` (the signature, also
  // what gets stored as asked_by) cannot tell the main window from its sides.
  // ⚠️ inside a transaction only.
  function openAsk(row, { who, text, orderId, origin }) {
    let hold_ = null;
    if (orderId) {
      hold_ = hold.pauseOrder({ id: orderId, actor: who, reason: holdReasonOf(text) });
      // cannot hold ⇒ throw ⇒ the whole transaction rolls back — the ask is not
      // created either (⛔ half-done).
      if (!hold_.ok) bad(hold_.status === 404 ? `order：${orderId} 这张单不存在` : `order：${orderId} 挂不起来 —— ${hold_.error}`);
    }
    const id = Number(S.ins.run({ thread: row.name, text, asked_by: who, asked_at: isoLocal(),
      estimated: 0, order_id: orderId || null }).lastInsertRowid);
    logLine(row, who, `待拍板：${oneLine(text)}${orderId ? `（挂起 ${orderId}）` : ''}`);
    const effects = hold_ ? (hold_.effects || []) : [];
    // Tell the main agent unless the question started AT the main window. The
    // verdict reads the origin window (skipsMainAgent's 'window' branch in
    // user-reports.js is the same one-line comparison, `windowId ===
    // main.window`; it sits in an upper block, so this file keeps the
    // comparison instead of requiring it). Without an origin window, `who`
    // keeps the old verdicts: a roster window by window, anything else (a
    // workspace id, a home identity, the thread owner) by workspace.
    const main = mainAgent.resolve();
    const from = origin || null;
    const message = askDmText({ id, project: projectOf(row), thread: row.name,
      askerName: displayOf(from || who), text, orderId });
    if (main.window) {
      const originIsWindow = Boolean(from) && roster().some((a) => a.id === from);
      let askerIsMain;
      if (originIsWindow) {
        askerIsMain = from === main.window;
      } else {
        const asker = roster().find((a) => a.id === who || a.workspace === who
          || a.workspaceIdentity?.id === who);
        askerIsMain = asker?.id === who
          ? who === main.window
          : Boolean(asker?.workspace) && asker.workspace === main.workspace;
      }
      if (!askerIsMain) {
        effects.push({ type: 'dm', target: main.window, source: `ask:${id}`, ask: id, thread: row.name, message });
      }
    } else {
      effects.push({ type: 'dm', target: 'main', source: `ask:${id}`, undeliverable: true, message });
    }
    if (phonePush) {
      effects.push({ type: 'push', ask: id, notificationId: `ask-${id}`,
        title: `待拍板 · ${row.name}`, body: headOf(text, PUSH_TEXT_MAX) });
    }
    return { id, effects };
  }

  function askOrThrow(id) {
    const a = get(id);
    if (!a) { const e = new Error(`没有待拍板 #${id}`); e.code = 'not_found'; throw e; }
    return a;
  }
  function closedAlready(a) {
    const e = new Error(`待拍板 #${a.id} 已经收了（${a.closed_by}，${a.closed_at}）`); e.code = 'already_closed'; throw e;
  }

  // Close one ask (shared by the close endpoint and the legacy-PATCH translator).
  // ⚠️ inside a transaction only. Held order resumes only when it is paused AND
  // its pause_reason is the one this ask wrote (contract §4/§5).
  function closeAskRow(row, a, { by, decision }) {
    S.close.run(by, decision, isoLocal(), a.id);
    logLine(row, by, `定了：${oneLine(decision)}（待拍板 #${a.id}）`);
    if (!a.order_id) return { order: null, effects: [] };
    const o = store.order.getById.get(a.order_id);
    let why = null;
    if (!o) why = `${a.order_id} 不在了`;
    else if (o.status !== 'paused') why = `${o.id} 现在是 ${o.status}，不在挂起，没动它`;
    else if (o.blocked_by || o.pause_reason !== holdReasonOf(a.text)) why = `${o.id} 现在挂着别的原因（${o.blocked_by ? `等 ${o.blocked_by}` : o.pause_reason || '没写原因'}），没动它`;
    if (why) return { order: { id: a.order_id, resumed: false, reason: why }, effects: [] };
    const r = hold.resumeOrder({ id: o.id, actor: by });
    if (!r.ok) bad(`order：${o.id} 恢复不了 —— ${r.error}`);
    return { order: { id: o.id, resumed: true }, effects: r.effects || [] };
  }

  const touch = (name) => store.thread.touch.run(name);

  const askTx = store.transaction(({ name, who, text, order, origin }) => {
    const row = threadRow(name);
    if (!row || row.archived_at) { const e = new Error(`没有这条线：${name}`); e.code = 'not_found'; throw e; }
    // A private thread has no ask surface at all (contract death table).
    if ((row.space || 'public') === 'private') { const e = new Error('private_no_asks'); e.code = 'private_no_asks'; throw e; }
    const w = textOf(who, 'who', HOLDER_MAX);
    const t = textOf(text, 'text', TEXT_MAX);
    const orderId = order == null || order === '' ? null : String(order).trim();
    const { id, effects } = openAsk(row, { who: w, text: t, orderId, origin });
    touch(row.name);
    return { ask: fmt(S.one.get(id), projectOf(row)), effects };
  });
  /** 问 POST /api/threads/:thread/asks ⇒ { ask, undelivered } */
  function askOn(args) { const r = askTx(args); return r; }

  const replyTx = store.transaction(({ id, to, cc, text }) => {
    const a = askOrThrow(id);
    if (a.state === 'closed') closedAlready(a);
    const row = threadRow(a.thread);
    if (!row) { const e = new Error(`没有这条线：${a.thread}`); e.code = 'not_found'; throw e; }
    const t = textOf(text, 'text', REPLY_MAX);
    const want = to == null || to === '' ? a.asked_by : String(to).trim();
    if (!windowExists(want)) bad(`to：「${to}」不在窗口名册里`, 'bad_request');
    if (cc != null && !Array.isArray(cc)) bad('cc 要是窗口 id 的数组');
    const copies = [...new Set((cc || []).map((n) => String(n ?? '').trim()))].filter(Boolean);
    for (const c of copies) {
      if (!windowExists(c)) bad(`cc：「${c}」不在窗口名册里`, 'bad_request');
    }
    const ccs = copies.filter((n) => n !== want);
    S.reply.run(want, JSON.stringify(ccs), t, isoLocal(), a.id);
    logLine(row, 'human',
      `回复了待拍板 #${a.id}（回给 ${displayOf(want)}${ccs.length ? `，抄送 ${ccs.map(displayOf).join('、')}` : ''}）：${oneLine(t)}`);
    touch(row.name);
    // The reply body carries five things (contract §4): the question, which
    // project · thread it came from, her reply, who got cc'd, and how to close.
    const body = [
      `【待拍板 #${a.id} 有回复了】${whereOf(row)}`,
      `问题（${displayOf(a.asked_by)}）：${a.text}`,
      `她的回复：${t}`,
      `抄送：${ccs.length ? ccs.map(displayOf).join('、') : '没有抄送'}`,
      `讨论完、定下来就收单：用 mousecrew_crew 里收这一件的那个工具，带这件的 id（#${a.id}）`,
    ].join('\n');
    const effects = [{ type: 'dm', target: want, source: `ask:${a.id}`, ask: a.id, thread: row.name, message: body }];
    for (const c of ccs) {
      effects.push({ type: 'dm', target: c, source: `ask:${a.id}`, ask: a.id, thread: row.name, message: `抄送：这件交给了 ${displayOf(want)}\n${body}` });
    }
    return { ask: fmt(S.one.get(a.id), projectOf(row)), effects };
  });
  function replyAsk(args) { const r = replyTx(args); return r; }

  const closeTx = store.transaction(({ id, who, decision }) => {
    const a = askOrThrow(id);
    if (a.state === 'closed') closedAlready(a);
    const row = threadRow(a.thread);
    if (!row) { const e = new Error(`没有这条线：${a.thread}`); e.code = 'not_found'; throw e; }
    const by = textOf(who, 'who', HOLDER_MAX);
    const d = textOf(decision, 'decision', TEXT_MAX);
    const { order, effects } = closeAskRow(row, a, { by, decision: d });
    touch(row.name);
    return { ask: fmt(S.one.get(a.id), projectOf(row)), order, effects };
  });
  function closeAsk(args) { const r = closeTx(args); return r; }

  /** 列 GET /api/asks — state default open,replied; project/thread filters;
   *  include_archived=1 keeps asks on archived threads (same default as the
   *  thread list: archived threads are out of sight). The words and rows come
   *  from createAskReads: the legacy read is the same SELECT without a LIMIT,
   *  so the two reads can never drift. */
  function listAsks({ state, project, thread, space, includeArchived, id } = {}) {
    const w = reads.wordsOf({ state, project, thread, space, includeArchived, id });
    return reads.listRows(w, fmt);
  }
  function listAsksPage(args) {
    return reads.listAsksPage(args, fmt);
  }

  // §5 legacy PATCH needs_human: split the new value into lines (trim, blanks out)
  // and diff against this thread's unclosed asks — kept lines untouched, missing
  // ones closed ("从 needs_human 清掉"), new ones opened (no order hold, who = the
  // PATCH's who or the thread owner). Empty value = close all.
  // Compared by line-count: two identical asks stay two; one left closes the later.
  const replacePendingTx = store.transaction(({ name, value, who, origin }) => {
    const row = threadRow(name);
    if (!row) { const e = new Error(`没有这条线：${name}`); e.code = 'not_found'; throw e; }
    // A private thread has no ask surface at all — same verdict as the ask
    // route, so the PATCH needs_human translation cannot slip one in.
    if ((row.space || 'public') === 'private') { const e = new Error('private_no_asks'); e.code = 'private_no_asks'; throw e; }
    const by = String(who ?? '').trim() || row.owner;
    const left = String(value ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const effects = [];
    for (const a of unclosedRows(db, name)) {
      const i = left.indexOf(oneLine(a.text));
      if (i >= 0) { left.splice(i, 1); continue; }
      effects.push(...closeAskRow(row, a, { by, decision: '从 needs_human 清掉' }).effects);
    }
    for (const text of left) {
      if (text.length > TEXT_MAX) bad(`needs_human 有一行超过 ${TEXT_MAX} 字`);
      effects.push(...openAsk(row, { who: by, text, origin }).effects);
    }
    touch(row.name);
    return { effects };
  });
  function replacePending(args) {
    const r = replacePendingTx(args);
    return { effects: r.effects, thread: threadRow(args.name) };
  }

  // Play effects AFTER the transaction commits. dm → the shared delivery in ask-dm.js:
  // it resolves once the line is in that window's queue, ⛔ when its turn ends. The 'main' placeholder and
  // any failed send land in `undelivered` by target name; card/wake → hold.play. 按表启动：几份 dm 互不
  // 等待，但⛔ 越过排在它前面的 card/wake。
  async function runEffects(effects) {
    const list = effects || [];
    const sending = new Map(); const undelivered = [];
    for (const e of list) {
      if (e.type === 'push') {
        try { void phonePush?.notify('ask', e.ask, e.title, e.body, [], e.notificationId).catch(() => {}); }
        catch (err) { say(`推送没做成：${err.message}`); }
        continue;
      }
      if (e.type !== 'dm') {
        try { hold.play([e]); } catch (err) { say(`${e.type} 没做成：${err.message}`); }
        continue;
      }
      const pending = e.undeliverable || !manager ? Promise.reject(new Error('no target'))
        : deliverAskDm({ dispatcher, manager, say }, e.target, e.message, e);
      pending.catch(() => {});
      sending.set(e, pending);
    }
    for (const [e, pending] of sending) await pending.catch(() => { undelivered.push(e.target); });
    return undelivered;
  }

  return {
    STATES, TEXT_MAX, REPLY_MAX,
    oneLine, fmt, get, pendingText, unclosedAsks, recipients,
    askOn, replyAsk, closeAsk, listAsks, listAsksPage, replacePending, runEffects,
  };
}

module.exports = { createThreadAsks, unclosedAsksOf };
