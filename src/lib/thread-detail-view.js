// thread-detail-view.js — the thread detail read's shape: the newest log page
// of the current phase, the discussion period paged backwards, the plan plus
// progress, branches and orders. Split out of routes/threads.js for the
// length gate: the door (visibility judgement, parameter validation) stays in
// the route; this file owns nothing but how a detail body is assembled from
// the store. Cursor decoding for both paging surfaces lives here too — one
// shape, one answer ({ code: 'invalid_cursor' }) for every bad cursor.

const metadata = require('./thread-metadata');
const { encodeCursor, decodeCursor } = require('./list-page');

const LOG_PAGE = 50;

function createThreadDetailView({ store, askFlow, isCancelClose }) {
  const phaseOf = (row) => (row.status === 'discussing' ? 'discussing' : 'current');

  // The discussion period paged backwards, same page shape as logPage:
  // newest-first SELECT reversed here, the cursor names the oldest id shown.
  function discussionPage(row, cursor) {
    const rows = cursor
      ? store.threadLog.discussionBefore.all(row.name, cursor.before, LOG_PAGE + 1)
      : store.threadLog.discussionLatest.all(row.name, LOG_PAGE + 1);
    const log = rows.slice(0, LOG_PAGE).reverse();
    return {
      discussion_log: log,
      discussion_cursor: rows.length > LOG_PAGE ? encodeCursor({ thread: row.name, phase: 'discussing', before: log[0].id }) : null,
    };
  }

  // decodeCursor plus the page-1 bindings every log cursor carries. null means
  // no cursor given; false means the answer was already written (400).
  function readPagingCursor(res, raw, thread, phase) {
    if (raw === undefined) return null;
    const cursor = decodeCursor(raw);
    const valid = cursor && typeof cursor === 'object' && !Array.isArray(cursor)
      && cursor.thread === thread && cursor.phase === phase
      && Number.isInteger(cursor.before) && cursor.before > 0;
    if (valid) return cursor;
    res.status(400).json({ code: 'invalid_cursor' });
    return false;
  }

  /** Every thread's own columns and defaults; the list stops after this plus progress. */
  function common(row) {
    return {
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
    };
  }

  /** A list row: light fields only, no log, plan, branches, orders or asks. */
  function listRow(row) {
    return {
      ...common(row),
      progress: metadata.progress(store, row, isCancelClose).progress,
      ...(askFlow ? { needs_human: askFlow.pendingText(row.name) } : {}),
    };
  }

  // The newest page of the current phase, ascending, each line with its id. The
  // cursor is the oldest id shown, so the next page is the 50 lines before it.
  function logPage(row, cursor) {
    const phase = phaseOf(row);
    const discussing = phase === 'discussing';
    const read = discussing
      ? (cursor ? store.threadLog.allBefore : store.threadLog.allLatest)
      : (cursor ? store.threadLog.currentBefore : store.threadLog.currentLatest);
    const rows = cursor
      ? read.all(row.name, cursor.before, LOG_PAGE + 1)
      : read.all(row.name, LOG_PAGE + 1);
    const log = rows.slice(0, LOG_PAGE).reverse();
    return {
      log,
      log_cursor: rows.length > LOG_PAGE ? encodeCursor({ thread: row.name, phase, before: log[0].id }) : null,
      log_count: (discussing
        ? store.threadLog.totalCount
        : store.threadLog.currentCount).get(row.name).n,
    };
  }

  /** A thread plus its plan and one log page — the shape every detail read returns. */
  function detail(row, { discussion = false, cursor = null, discussionCursor = undefined, paged = false } = {}) {
    if (!row) return null;
    const { plan, progress } = metadata.progress(store, row, isCancelClose);
    const phase = phaseOf(row);
    return {
      ...common(row),
      // The discussion period folds behind the card once the thread is building:
      // `log` is the current phase, `discussion_log_count` says how much is folded.
      discussion_log_count: phase === 'discussing' ? 0 : store.threadLog.discussionCount.get(row.name).n,
      ...(discussion
        ? (paged ? discussionPage(row, discussionCursor) : { discussion_log: store.threadLog.discussion.all(row.name) })
        : {}),
      progress,
      plan,
      ...logPage(row, cursor),
      ...metadata.related(store, row, isCancelClose),
      // needs_human is derived now: unclosed asks, oldest first, one line each
      // (the column itself stays empty — thread-asks migration + translate).
      ...(askFlow ? {
        needs_human: askFlow.pendingText(row.name),
        asks: askFlow.unclosedAsks(row.name),
      } : {}),
    };
  }

  return { detail, logPage, discussionPage, readPagingCursor, common, listRow, phaseOf, LOG_PAGE };
}

module.exports = { createThreadDetailView };
