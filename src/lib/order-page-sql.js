'use strict';

// SQL text shapes for reading the order list: the light column list and the
// WHERE pieces. db-store prepares the live statements from these; the shapes
// live here so what runs in production and what the read contract pins is one
// text.
//
// Every filter is presence-keyed: a filter the caller did not ask for is not
// in the SQL at all, and one they did ask for is a hard clause (equality / IN
// / NOT IN), never the (@x IS NULL OR col = @x) form. The nullable form lets
// one prepared statement serve every binding, but the planner then scans the
// created index row by row even for a thread read — the rows scanned grow with
// the table instead of with what the filter matches. Statements are cached by
// which filters are present, so the small fixed set of keys is all that ever
// gets prepared.

const LIGHT = `id, project_id, parent_order_id, title, status, assignee, repo, priority,
    commit_hash, git_branch, files_changed, blocked_by, pause_reason, needs_restart,
    audit_revision, frozen, created_by, created_at, updated_at, completed_at`;

// The presence keys, in the order the cache key bits are read.
const FILTER_KEYS = ['status', 'project', 'open', 'q', 'thread', 'assignees'];

const keyOf = (presence) => FILTER_KEYS.map(key => (presence[key] ? '1' : '0')).join('');

// TERMINAL_SQL is the status literals for the open read, inlined by db-store
// from the transition table: a partial index can only match a WHERE it can
// prove, and json_each(@terminal) proves nothing. db.js builds the matching
// index from the same literals, so the predicate and the index cannot drift.
const hardClauses = {
  status: 'status = @status',
  project: 'project_id = @project',
  open: 'status NOT IN (SELECT value FROM json_each(@terminal))',
  openHard: null, // filled by db-store: 'status NOT IN (<terminal literals>)'
  q: "(lower(id) LIKE @q ESCAPE '\\' OR lower(title) LIKE @q ESCAPE '\\' OR lower(assignee) LIKE @q ESCAPE '\\')",
  thread: 'thread = @thread',
  assignees: 'assignee IN (SELECT value FROM json_each(@assignees))',
};

// Old-schema fallback: no thread / assignee columns exist. An absent filter is
// not in the SQL (same as the main form); a present one is a zero-match clause
// that references no missing column — a bounded answer over an empty set.
const fallbackClauses = {
  thread: 'NULL = @thread',
  assignees: 'NULL IN (SELECT value FROM json_each(@assignees))',
};

// → WHERE text for exactly the filters in `presence`. `terminalSql` is the
// hard open clause; when absent the json_each form is used.
const orderWhere = (presence, { fallback = false, terminalSql = null } = {}) => {
  const clauses = [];
  for (const key of FILTER_KEYS) {
    if (!presence[key]) continue;
    if (fallback && fallbackClauses[key]) {
      clauses.push(fallbackClauses[key]);
    } else if (key === 'open' && terminalSql) {
      clauses.push(terminalSql);
    } else {
      clauses.push(hardClauses[key]);
    }
  }
  return clauses.length ? `WHERE ${clauses.join('\n      AND ')}` : '';
};

const DISTINCT_ASSIGNEES = 'SELECT DISTINCT assignee FROM work_orders WHERE assignee IS NOT NULL';

// The continuation is either there as a hard tuple comparison or not there at
// all. Row values compare lexicographically exactly like the ORDER BY, so a
// tie on created_at continues inside the same timestamp by id; the nullable
// form (@before_at IS NULL OR …) and the OR chain both lose the index and scan
// the table row by row.
const IDS_TAIL = 'ORDER BY created_at DESC, id DESC LIMIT @limit';
const IDS_CURSOR = '(created_at, id) < (@before_at, @before_id)';

const withTail = (where, cursor) => {
  const clauses = [where && where.replace(/^WHERE\s+/, ''), cursor ? IDS_CURSOR : null].filter(Boolean);
  const head = clauses.length ? `WHERE ${clauses.join('\n      AND ')}\n      ` : '';
  return `${head}${IDS_TAIL}`;
};

const idsScanSql = (presence, options) => `SELECT id, created_at FROM work_orders ${withTail(orderWhere(presence, options), Boolean(options && options.cursor))}`;
const lightScanSql = (presence, options) => `SELECT ${LIGHT}, thread, brain, delivery_flow FROM work_orders ${orderWhere(presence, options)}
      ORDER BY created_at DESC, id DESC`;
const lightScanFallbackSql = (presence, options) => `SELECT ${LIGHT} FROM work_orders ${orderWhere(presence, { ...options, fallback: true })}
      ORDER BY created_at DESC, id DESC`;
const fullScanSql = (presence, options) => `SELECT * FROM work_orders ${orderWhere(presence, options)}
      ORDER BY created_at DESC, id DESC`;

module.exports = {
  LIGHT, FILTER_KEYS, keyOf, orderWhere, DISTINCT_ASSIGNEES,
  idsScanSql, lightScanSql, lightScanFallbackSql, fullScanSql,
};
