'use strict';

const express = require('express');
const { parseQuery, sourceQuery } = require('../lib/message-search-query');
const { createHomeDmSearch } = require('../lib/home-dm-search');
const deviceKeyMay = require('../lib/device-key-may');

function createMessagesRouter({ store, manager, requireToken, homeBridge, logbook }) {
  const router = express.Router();
  const read = createHomeDmSearch({ store, manager, homeBridge, logbook });
  void store.search.start().catch(() => {});
  router.get('/api/messages/search', requireToken, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.mousecrewAuth?.kind === 'device' && (typeof req.query.window !== 'string'
      || req.query.group !== undefined || req.query.meeting !== undefined
      || !deviceKeyMay(req, { window: req.query.window }))) return res.status(403).json({ error: 'forbidden' });
    try {
      const parsed = parseQuery(req.query), window = typeof req.query.window === 'string' ? manager.get(req.query.window) : null;
      const device = window?.bridged ? window.bridgedDevice : undefined;
      const query = sourceQuery(parsed, device);
      const result = query.source || device && req.mousecrewAuth?.kind === 'device'
        ? await store.search.search({ ...query, memberDevice: device }) : await read(query);
      result.hits = result.hits.map(hit => ({ ...hit,
        windowName: hit.windowId ? manager.get(hit.windowId)?.displayName ?? null : null,
      }));
      return res.json(result);
    } catch (error) {
      const code = ['invalid_query', 'invalid_before'].includes(error.code) ? error.code : 'search_unavailable';
      return res.status(code === 'search_unavailable' ? 503 : 400).json({ error: code });
    }
  });
  return router;
}

module.exports = createMessagesRouter;
