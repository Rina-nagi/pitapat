'use strict';

const express = require('express');
const Calls = require('../lib/calls');

function createCallsRouter({ manager, requireToken, voice, windows, logbook }) {
  const router = express.Router();
  const calls = new Calls({ manager, voice, windows, logbook });
  router.calls = calls;
  router.post('/api/agents/:id/call-ticket', requireToken, async (req, res) => {
    const resume = typeof req.body?.resume === 'string' && req.body.resume ? req.body.resume : null;
    const { status, body } = await calls.issue(req.params.id, resume);
    res.status(status).json(body);
  });
  return router;
}

module.exports = createCallsRouter;
