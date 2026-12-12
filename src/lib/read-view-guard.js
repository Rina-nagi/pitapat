'use strict';

function requireReadView(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const query = req.query, path = req.path.replace(/\/$/, '').toLowerCase();
  let refusal;
  if (path === '/api/threads' && !['limit', 'cursor', 'thread', 'counts'].some(key => query[key] !== undefined)) {
    refusal = { code: 'list_needs_page', error: '列线要带 limit（每页最多 200），翻页带回包里的 nextCursor；按名字带 thread=，计数带 counts=project' };
  } else if (path === '/api/asks' && query.id === undefined && query.limit === undefined && query.cursor === undefined
    && String(query.state ?? '').split(',').some(state => state.trim() === 'closed')) {
    refusal = { code: 'list_needs_page', error: '关了的问话要带 limit 按页读' };
  } else if (/^\/api\/maps\/[^/]+\/?$/.test(path) && !['root', 'parent', 'item'].some(key => query[key] !== undefined)) {
    refusal = { code: 'map_needs_view', error: '带 root=1 看进度，parent=<id>（空是根）看一层，item=<id> 看一项' };
  } else if (path === '/api/thread-watches' && query.open === undefined && query.ended === undefined) {
    refusal = { code: 'watches_needs_view', error: '带 open=1 看开着的，ended=1&limit=<n> 按页看结束的' };
  }
  return refusal ? res.status(400).json(refusal) : next();
}

module.exports = { requireReadView };
