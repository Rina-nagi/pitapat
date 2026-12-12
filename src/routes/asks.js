// routes/asks.js — the "pending her decision" endpoints (generic build).
// Paths/bodies/replies are the shared contract, identical to the server half so
// the mouse-side tools don't fork:
//   ask    POST /api/threads/:thread/asks  { who, text, order? }  ⇒ 201 { ask, undelivered }
//   list   GET  /api/asks?state=&project=&thread=&include_archived= ⇒ { asks: [ask…] }
//   reply  POST /api/asks/:id/reply        { to, cc: [], text }   ⇒ { ask, undelivered }
//   close  POST /api/asks/:id/close        { who, decision }      ⇒ { ask, order }
//
// Auth (contract §3): ask/close are small-machine routes — the three entries in
// require-token's SCOPED_ROUTES admit scoped tokens and stamp `who` from the token
// (bodyIdentity). Reply is deliberately NOT scoped: a scoped token 403s at the
// gate, and here server/phone/device auth passes (it's hers alone). List is any
// authenticated caller.
// Everything below the endpoint is lib/thread-asks + lib/order-hold; ⛔ no DB here.

const express = require('express');
const { createMigrationGate } = require('../lib/thread-migration-gate');
const { askListAccess, threadAccess } = require('../lib/thread-visibility');
const { authenticatedAgent } = require('../lib/require-token');
const deviceKeyMay = require('../lib/device-key-may');
const { requireReadView } = require('../lib/read-view-guard');

function createAsksRouter({ requireToken, store, askFlow, manager }) {
  const asks = askFlow;
  const router = express.Router();
  router.use(requireToken, requireReadView);
  // Same refused-rebuild write door as routes/threads, scoped to the two
  // prefixes this router actually serves (ask lives under /api/threads/:t/asks,
  // the rest under /api/asks). This router is mounted BEFORE the threads
  // router in server.js: a bare '/api/threads' prefix would answer every
  // thread write itself and the threads gate would never run; unscoped it
  // would also reach the routers mounted after.
  router.use(['/api/threads/:thread/asks', '/api/asks'], createMigrationGate(store));

  const boom = (res, e) => {
    if (e.code === 'not_found') return res.status(404).json({ error: e.message });
    if (e.code === 'already_closed') return res.status(409).json({ error: e.message });
    return res.status(400).json({ error: e.message });
  };

  // Scoped tokens bind who themselves; device keys must prove both the mouse
  // and the originating window. Desktop and phone callers cannot ask or close.
  const machineOnly = (req, res) => {
    if (req.mousecrewAuth?.kind === 'scoped') return true;
    if (req.mousecrewAuth?.kind === 'device'
        && deviceKeyMay(req, { mouse: req.body?.who })
        && deviceKeyMay(req, { window: authenticatedAgent(req) })) return true;
    res.status(403).json({ error: 'forbidden' });
    return false;
  };

  router.post('/api/threads/:thread/asks', async (req, res) => {
    if (!machineOnly(req, res)) return;
    const row = store.thread.get.get(req.params.thread);
    const access = row ? threadAccess(req, manager, row, { write: req.mousecrewAuth?.kind !== 'device' }) : 'hide';
    if (access === 'hide') return res.status(404).json({ error: 'thread_not_found' });
    if (access === 'forbid') return res.status(403).json({ error: 'forbidden' });
    const { who, text, order } = req.body || {};
    try {
      // who is the token's signature identity (the crew tools sign thread_*
      // with the workspace identity); the window that actually initiated the
      // question rides separately so the notify verdict can tell the main
      // window from its sides. Same reading as home-data's identity().
      const origin = req.mousecrewOriginatingAgent || authenticatedAgent(req) || null;
      const r = asks.askOn({ name: req.params.thread, who, text, order, origin });
      const undelivered = await asks.runEffects(r.effects);
      res.status(201).json({ ask: r.ask, undelivered });
    } catch (e) { boom(res, e); }
  });

  router.get('/api/asks/recipients', (req, res) => {
    res.json({ recipients: asks.recipients() });
  });

  router.get('/api/asks', (req, res) => {
    const { state, project, thread, space, include_archived, id, limit, cursor } = req.query;
    const access = askListAccess(req, space);
    if (access === 'forbid') return res.status(403).json({ error: 'forbidden' });
    if (access === 'empty') return res.json({ asks: [] });
    const args = { state, project, thread, space, includeArchived: include_archived === '1', id };
    try {
      if (limit !== undefined || cursor !== undefined) {
        return res.json(asks.listAsksPage({ ...args, limit, cursor }));
      }
      return res.json({ asks: asks.listAsks(args) });
    } catch (e) {
      if (e && e.code === 'invalid_cursor') return res.status(400).json({ code: 'invalid_cursor' });
      return boom(res, e);
    }
  });

  router.post('/api/asks/:id/reply', async (req, res) => {
    // Hers only: a server token, phone key, or member device. A scoped token is
    // already refused by requireToken (reply is not in SCOPED_ROUTES).
    const kind = req.mousecrewAuth?.kind;
    if (kind !== 'server' && kind !== 'phone' && kind !== 'device') {
      return res.status(403).json({ error: 'forbidden' });
    }
    const { to, cc, text } = req.body || {};
    try {
      const r = asks.replyAsk({ id: req.params.id, to, cc, text });
      const undelivered = await asks.runEffects(r.effects);
      res.json({ ask: r.ask, undelivered });
    } catch (e) { boom(res, e); }
  });

  router.post('/api/asks/:id/dismiss', async (req, res) => {
    const kind = req.mousecrewAuth?.kind;
    if (kind !== 'server' && kind !== 'phone' && kind !== 'device') {
      return res.status(403).json({ error: 'forbidden' });
    }
    try {
      const r = asks.closeAsk({ id: req.params.id, who: 'human', decision: '收起了，没有回话' });
      const undelivered = await asks.runEffects(r.effects);
      res.json({ ask: r.ask, order: r.order, ...(undelivered.length ? { undelivered } : {}) });
    } catch (e) { boom(res, e); }
  });

  router.post('/api/asks/:id/close', async (req, res) => {
    if (!machineOnly(req, res)) return;
    const { who, decision } = req.body || {};
    try {
      const r = asks.closeAsk({ id: req.params.id, who, decision });
      const undelivered = await asks.runEffects(r.effects);
      res.json({ ask: r.ask, order: r.order, ...(undelivered.length ? { undelivered } : {}) });
    } catch (e) { boom(res, e); }
  });

  return router;
}

module.exports = { createAsksRouter };
