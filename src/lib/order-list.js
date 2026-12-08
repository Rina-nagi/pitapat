// order-list.js — GET /api/orders on a mousecrew home: the filters (all given
// ones apply together), plus ?ids (only these orders) and ?brief=title (only id
// and title per row). A list read either pages (limit / cursor), picks ids, or
// stays inside a bound that cannot grow with the table (open=1, one thread) —
// everything else answers 400 list_needs_page.

const { encodeCursor, decodeCursor, pageLimit } = require('./list-page');
const { parseOrderFlow } = require('./delivery-flow');

const FILTERS = ['project_id', 'status', 'assignee', 'thread', 'open'];
const IDS_AT_MOST = 200;
const ORDER_ID = /^[A-Z]+-\d+$/;

function idsError(value) {
  if (typeof value !== 'string') return 'ids 要是一个逗号分隔的字符串';
  const ids = [...new Set(value.split(','))];
  const bad = ids.find(id => !ORDER_ID.test(id));
  if (bad !== undefined) return `ids 里的 ${JSON.stringify(bad)} 不是单号（要像 APP-12）`;
  if (ids.length > IDS_AT_MOST) return `ids 一次最多 ${IDS_AT_MOST} 个，收到 ${ids.length} 个`;
  return null;
}

function withFlow(row) {
  return { ...row, delivery_flow: parseOrderFlow(row.delivery_flow) };
}

/** SQLite lower() only folds ASCII; a `q` is a substring match on id, title and assignee. */
function likeOf(q) {
  return `%${q.toLowerCase().replace(/[\\%_]/g, c => `\\${c}`)}%`;
}

function queryError(query) {
  if (query.open !== undefined && query.open !== '1') {
    return `open 只认 1（只要没关掉的单），收到 ${JSON.stringify(query.open)}`;
  }
  if (query.q !== undefined && typeof query.q !== 'string') return 'q 要是字符串';
  return null;
}

function pageFilters(query) {
  return {
    status: query.status ?? null,
    project_id: query.project_id ?? null,
    open: query.open === '1' ? 1 : 0,
    q: query.q ? query.q : null,
    thread: query.thread ?? null,
    assignee: query.assignee ?? null,
  };
}

const CURSOR_KEYS = ['status', 'project_id', 'open', 'q', 'thread', 'assignee'];

function cursorBefore(query, filters) {
  const cursor = decodeCursor(query.cursor);
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return null;
  const same = CURSOR_KEYS.every(key => (cursor[key] ?? null) === filters[key]);
  const before = cursor.before;
  const valid = same && before && typeof before === 'object'
    && typeof before.created_at === 'string' && ORDER_ID.test(before.id);
  return valid ? before : null;
}

// Aliases resolve to the names this base actually carries, so the SQL filter
// answers exactly what the old whole-read JS filter answered (one mouse, several names).
function aliasSet(store, assignment, requested) {
  if (!requested) return [];
  return store.orderPage.assignees.all().map(row => row.assignee)
    .filter(stored => assignment.matches(stored, requested));
}

function presenceOf(filters, assignees) {
  return {
    status: Boolean(filters.status),
    project: Boolean(filters.project_id),
    open: filters.open === 1,
    q: Boolean(filters.q),
    thread: Boolean(filters.thread),
    assignees: Boolean(filters.assignee && assignees),
  };
}

// A filter that is not in the presence is not in the SQL either, and binding a
// name the statement does not have is an error — the bound object carries
// exactly the present filters. An assignee asked for with zero matching
// aliases stays present (the IN matches nothing), never degrades to "no filter".
function bind(filters, assignees) {
  const presence = presenceOf(filters, assignees);
  const bound = {};
  if (presence.status) bound.status = filters.status;
  if (presence.project) bound.project = filters.project_id;
  if (presence.q) bound.q = likeOf(filters.q);
  if (presence.thread) bound.thread = filters.thread;
  if (presence.assignees) bound.assignees = JSON.stringify(assignees);
  return { presence, bound };
}

function pageOf(store, assignment, query) {
  const filters = pageFilters(query);
  const before = query.cursor === undefined ? null : cursorBefore(query, filters);
  if (query.cursor !== undefined && !before) return { status: 400, body: { code: 'invalid_cursor' } };
  const limit = pageLimit(query.limit);
  const { presence, bound } = bind(filters, aliasSet(store, assignment, filters.assignee));
  const statement = store.orderPage.idsScan(presence, { cursor: Boolean(before) });
  const ids = statement.all({
    ...bound,
    ...(before ? { before_at: before.created_at, before_id: before.id } : {}),
    limit: limit + 1,
  });
  const page = ids.slice(0, limit);
  const last = page[page.length - 1];
  return {
    status: 200,
    body: {
      orders: page.length ? store.orderPage.rows.all(JSON.stringify(page.map(row => row.id))).map(withFlow) : [],
      nextCursor: ids.length > limit ? encodeCursor({ ...filters, before: last }) : null,
    },
  };
}

// open=1 and one thread are the only bounded whole-array reads left: both cut
// in SQL (assignee aliases too), so the rows a filter answers are exactly the
// ones the database scanned.
function boundedRows(store, assignment, query) {
  const { presence, bound } = bind(pageFilters(query), aliasSet(store, assignment, query.assignee));
  return query.brief !== undefined ? store.orderPage.lightScan(presence).all(bound) : store.orderPage.fullScan(presence).all(bound);
}

function needsPage() {
  return {
    status: 400,
    body: {
      code: 'list_needs_page',
      error: '列表要带 limit（每页最多 200），翻页带回包里的 nextCursor',
    },
  };
}

// → { status, body } for the route to send as is.
function listOrders({ store, assignment }, query) {
  const error = queryError(query);
  if (error) return { status: 400, body: { error } };
  // 「指定了 thread」是筛选，「空的 thread」什么都不是：放过去既丢筛又整读，
  // 比拒了更糟（退化的边界在 presenceOf 认值、这里认键）。
  if (query.thread !== undefined && (typeof query.thread !== 'string' || query.thread.length === 0)) {
    return { status: 400, body: { error: 'thread 要是一个非空的字符串' } };
  }
  if (query.ids !== undefined) {
    if (FILTERS.some(key => query[key] !== undefined)) {
      return { status: 400, body: { error: `ids 不跟 ${FILTERS.join(' / ')} 一起用` } };
    }
    if (query.limit !== undefined || query.cursor !== undefined) {
      return { status: 400, body: { error: 'ids 不和 limit / cursor 一起用' } };
    }
    const bad = idsError(query.ids);
    if (bad) return { status: 400, body: { error: bad } };
    const list = JSON.stringify(query.ids.split(','));
    const rows = query.brief === undefined ? store.order.getByIds.all(list) : store.orderPage.rows.all(list);
    return { status: 200, body: query.brief === 'title' ? rows.map(({ id, title }) => ({ id, title })) : rows.map(withFlow) };
  }
  if (query.limit !== undefined || query.cursor !== undefined) return pageOf(store, assignment, query);
  if (query.open !== '1' && query.thread === undefined) return needsPage();
  const rows = boundedRows(store, assignment, query);
  return { status: 200, body: query.brief === 'title' ? rows.map(({ id, title }) => ({ id, title })) : rows.map(withFlow) };
}

module.exports = { listOrders };
