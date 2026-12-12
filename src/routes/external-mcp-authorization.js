'use strict';

const express = require('express');

function createAuthorizationRouter({ authorization, requireToken }) {
  const router = express.Router();
  router.use('/api/mcp/external', requireToken);
  const failed = (res, error) => res.status(400).json({
    error: 'external_mcp_authorization_failed', reason: error.message,
  });

  router.post('/api/mcp/external/:id/authorization', async (req, res) => {
    try { return res.json(await authorization.begin(req.params.id)); }
    catch (error) { return failed(res, error); }
  });
  router.delete('/api/mcp/external/:id/authorization', (req, res) => {
    try {
      authorization.entry(req.params.id);
      authorization.cancel(req.params.id);
      return res.json({ ok: true });
    } catch (error) { return failed(res, error); }
  });
  router.get('/api/mcp/external/:id/authorization', (req, res) => {
    try { return res.json(authorization.links(req.params.id)); }
    catch (error) { return failed(res, error); }
  });
  router.get('/oauth/mcp/callback', async (req, res) => {
    const message = await authorization.callback(req.query);
    res.set({
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    return res.type('html').send(`<!doctype html><html lang="zh"><meta charset="utf-8"><title>Pitapat 授权</title><p>${message}</p></html>`);
  });
  return router;
}

module.exports = createAuthorizationRouter;
