'use strict';

const { TERMINAL_STATES } = require('./order-state-machine');
const { decodeCursor, pageLimit } = require('./list-page');

function orderMatches(order, query) {
  const text = typeof query.q === 'string' && query.q ? query.q.toLowerCase() : null;
  const hit = !text || [order.id, order.title, order.assignee]
    .some(value => String(value || '').toLowerCase().includes(text));
  return hit
    && (!query.project_id || order.project_id === query.project_id)
    && (!query.status || order.status === query.status)
    && (!query.assignee || order.assignee === query.assignee)
    && (!query.thread || order.thread === query.thread)
    && (query.open === undefined || !TERMINAL_STATES.includes(order.status));
}

function listNeedsPage() {
  return {
    code: 'list_needs_page',
    error: '列表要带 limit（每页最多 200），翻页带回包里的 nextCursor',
  };
}

// 老服务器对 brief=title 回 400、不认 ids 时回全量：ids 每次现问、原样带上去由服务器判，回来按 ids 再筛。
function forwardOrdersByIds(forward, req, res) {
  const asked = [].concat(req.query.ids);
  const query = new URLSearchParams(asked.map(value => ['ids', String(value)]));
  query.set('brief', req.query.brief === 'title' ? 'title' : '1');
  const ids = new Set(asked.flatMap(value => String(value).split(',')));
  res.locals.homeReadFresh = true;
  return forward(res, 'get', `/api/orders?${query}`, undefined, (payload) => {
    if (!Array.isArray(payload)) throw new Error('invalid_orders');
    return payload.filter(order => ids.has(order.id) && orderMatches(order, req.query));
  });
}

function forwardOrderPage(forward, req, res) {
  // 形状进不了游标或页大小的，这边直接 400，不上服务器：同本机家那道门的回话形状。
  if (req.query.cursor !== undefined && typeof req.query.cursor !== 'string') {
    return res.status(400).json({ error: 'cursor 要是字符串' });
  }
  if (req.query.limit !== undefined && Array.isArray(req.query.limit)) {
    return res.status(400).json({ error: 'limit 只收一个值' });
  }
  if (typeof req.query.cursor === 'string' && decodeCursor(req.query.cursor) === null) {
    return res.status(400).json({ code: 'invalid_cursor' });
  }
  const query = new URLSearchParams({ brief: '1' });
  if (typeof req.query.limit === 'string') query.set('limit', String(pageLimit(req.query.limit)));
  for (const key of ['cursor', 'q', 'status', 'project_id', 'assignee', 'thread']) {
    if (typeof req.query[key] === 'string') query.set(key, req.query[key]);
  }
  if (req.query.open === '1') query.set('open', '1');
  return forward(res, 'get', `/api/orders?${query}`, undefined, (payload) => {
    const rows = Array.isArray(payload) ? payload : payload?.orders;
    if (!Array.isArray(rows)) throw new Error('invalid_orders');
    return {
      orders: rows.filter(order => orderMatches(order, req.query)),
      nextCursor: Array.isArray(payload) ? null : payload.nextCursor ?? null,
    };
  });
}

function forwardOrders(forward, req, res) {
  // 同本机家那道门：空或重复的 thread 不是筛选，放过去就是丢掉筛子整读，
  // 比拒了更糟——带页不带页一样，一个请求都不往服务器发。
  if (req.query.thread !== undefined && (typeof req.query.thread !== 'string' || req.query.thread.length === 0)) {
    return res.status(400).json({ error: 'thread 要是一个非空的字符串' });
  }
  if (req.query.open !== undefined && req.query.open !== '1') {
    return res.status(400).json({ error: `open 只认 1（只要没关掉的单），收到 ${JSON.stringify(req.query.open)}` });
  }
  if (req.query.ids !== undefined) {
    const mixed = ['project_id', 'status', 'assignee', 'thread', 'open', 'limit', 'cursor'].filter(key => req.query[key] !== undefined);
    if (mixed.length) return res.status(400).json({ error: `ids 不跟 ${mixed.join(' / ')} 一起用` });
    return forwardOrdersByIds(forward, req, res);
  }
  if (req.query.limit !== undefined || req.query.cursor !== undefined) return forwardOrderPage(forward, req, res);
  // 同本机家那道门：整份读只留 open=1 和一条线这两个不长着走的口。
  if (req.query.open !== '1' && req.query.thread === undefined) {
    return res.status(400).json(listNeedsPage());
  }
  const query = new URLSearchParams({ brief: '1' });
  if (req.query.open === '1') query.set('open', '1');
  if (typeof req.query.thread === 'string') query.set('thread', req.query.thread);
  if (req.query.project_id) query.set('project_id', req.query.project_id);
  else if (req.query.status) query.set('status', req.query.status);
  return forward(res, 'get', `/api/orders?${query}`, undefined, (payload) => {
    if (!Array.isArray(payload)) throw new Error('invalid_orders');
    return payload.filter(order => orderMatches(order, req.query));
  });
}


module.exports = { forwardOrders };
