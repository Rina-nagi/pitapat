const express = require('express');
const { authenticatedAgent, scopedRoute } = require('../lib/require-token');
const { askListAccess } = require('../lib/thread-visibility');
const { checkLogIntent, checkSet } = require('../lib/thread-rules');
const { orderWindowError } = require('../lib/order-window-guard');

function createMousecrewHomeDataRouter({ manager, identity, forward, homeFailure,
  readThreads, visibleHomeThread, threadWrite, refuse, homeBridge }) {
  const router = express.Router();
  const read = (req, res) => forward(res, 'get', req.originalUrl);

  function send(req, res, home) {
    const route = scopedRoute(req);
    const body = { ...(req.body || {}) };
    if (route?.bodyIdentity) body[route.bodyIdentity] = home.id;
    if (route?.ownerAssignment && body.field === 'owner') body.value = home.id;
    const ask = req.method === 'POST' && /^\/api\/threads\/[^/]+\/asks$/.test(req.path);
    const close = req.method === 'POST' && /^\/api\/asks\/[^/]+\/close$/.test(req.path);
    const origin = ask || close ? manager.get(req.mousecrewOriginatingAgent || authenticatedAgent(req))?.homeIdentity?.id : undefined;
    return forward(res, req.method.toLowerCase(), req.originalUrl, body, undefined, ask ? 201 : 200, origin);
  }

  router.get('/api/threads', readThreads);
  router.get('/api/threads/:name', async (req, res) => {
    const row = await visibleHomeThread(req, res);
    if (row) res.json(row);
  });
  router.post('/api/threads', (req, res) => {
    const home = identity(req, res);
    return home ? send(req, res, home) : undefined;
  });
  router.patch('/api/threads/:name', (req, res) => {
    const body = req.body || {};
    if (body.field !== 'status' && body.field !== 'space') {
      const verdict = checkSet(body.field, body.value);
      if (!verdict.ok) return refuse(res, verdict);
    }
    return threadWrite(req, res, home => send(req, res, home), { changeSpace: body.field === 'space' });
  });
  for (const action of ['plan', 'promote', 'demote', 'start', 'tick', 'close', 'finish', 'archive']) {
    router.post(`/api/threads/:name/${action}`, (req, res) => (
      threadWrite(req, res, home => send(req, res, home))
    ));
  }
  router.post('/api/threads/:name/plan/:idx/uncheck', (req, res) => (
    threadWrite(req, res, home => send(req, res, home))
  ));
  router.post('/api/threads/:name/log', (req, res) => {
    const verdict = checkLogIntent(req.body || {});
    return verdict.ok ? threadWrite(req, res, home => send(req, res, home)) : refuse(res, verdict);
  });
  router.post('/api/threads/:name/asks', (req, res) => (
    threadWrite(req, res, home => send(req, res, home), { scopedOnly: true })
  ));

  router.get('/api/asks/recipients', read);
  router.get('/api/asks', (req, res) => {
    const access = askListAccess(req, req.query.space);
    if (access === 'forbid') return res.status(403).json({ error: 'forbidden' });
    return access === 'empty' ? res.json({ asks: [] }) : read(req, res);
  });
  router.post('/api/asks/:id/reply', (req, res) => {
    if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ error: 'forbidden' });
    return forward(res, 'post', req.originalUrl, req.body || {});
  });
  router.post('/api/asks/:id/dismiss', (req, res) => {
    if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ error: 'forbidden' });
    return forward(res, 'post', req.originalUrl);
  });
  router.post('/api/asks/:id/close', (req, res) => {
    const home = identity(req, res, true);
    return home ? send(req, res, home) : undefined;
  });

  router.get('/api/maps/:project', read);
  const writeMap = (req, res) => {
    const home = identity(req, res);
    return home ? send(req, res, home) : undefined;
  };
  router.post('/api/maps', writeMap);
  router.patch('/api/maps/:id', writeMap);
  router.delete('/api/maps/:id', writeMap);

  // 「能不能建项目」看 ?archived=all 的 200 / 409（新建窗那张表、侧栏页签都这么判）：
  // 成员机的项目在家那台，这一格跟它别的项目口子一样拒。
  router.get('/api/projects', (req, res) => (
    req.query.archived === undefined
      ? read(req, res)
      : res.status(409).json({ error: '项目在家那台上建' })
  ));
  router.use('/api/projects', (_req, res) => res.status(409).json({ error: '项目在家那台上建' }));
  router.get('/api/orders', (req, res) => {
    const home = manager.get(req.query.assignee)?.workspaceIdentity;
    if (!home) return read(req, res);
    const url = new URL(req.originalUrl, 'http://localhost');
    url.searchParams.set('assignee', home.id);
    return forward(res, 'get', url.pathname + url.search);
  });
  router.get('/api/orders/:id', read);
  const writeOrder = async (req, res) => {
    if (!scopedRoute(req)?.bodyIdentity) return res.status(404).json({ error: 'not_found' });
    const home = identity(req, res);
    if (!home) return undefined;
    if (req.mousecrewAuth?.kind === 'scoped' && req.params.id) {
      try {
        const order = await homeBridge.requestData('get', `/api/orders/${encodeURIComponent(req.params.id)}`);
        const origin = req.mousecrewOriginatingAgent || authenticatedAgent(req);
        const error = orderWindowError(manager.get(origin), order, req.params.operation, req.body || {});
        if (error) return res.status(409).json(error);
      } catch (error) { return homeFailure(res, error); }
    }
    return send(req, res, home);
  };
  router.post('/api/orders', writeOrder);
  router.post('/api/orders/restart-done', writeOrder);
  router.post('/api/orders/:id/:operation', writeOrder);
  router.use(['/api/threads', '/api/asks', '/api/maps', '/api/orders'], (_req, res) => (
    res.status(404).json({ error: 'not_found' })
  ));
  return router;
}

module.exports = { createMousecrewHomeDataRouter };
