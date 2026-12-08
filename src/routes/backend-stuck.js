'use strict';

const express = require('express');

function validTime(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validReport(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.id === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(value.id)
    && validTime(value.lastHealthyAt) && validTime(value.killedAt)
    && (value.firstKilledAt === undefined || validTime(value.firstKilledAt))
    && Number.isInteger(value.stuckSeconds) && value.stuckSeconds >= 60
    && Number.isInteger(value.crashCount) && value.crashCount >= 1
    && (value.times === undefined || (Number.isInteger(value.times) && value.times >= 1));
}

function createBackendStuckRouter({ reporter }) {
  const router = express.Router();
  router.post('/api/agents/backend-stuck', (req, res) => {
    if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ error: 'forbidden' });
    if (!validReport(req.body)) return res.status(400).json({ error: 'invalid backend stuck report' });
    const result = reporter.accept({
      id: req.body.id,
      lastHealthyAt: req.body.lastHealthyAt,
      firstKilledAt: req.body.firstKilledAt || req.body.killedAt,
      killedAt: req.body.killedAt,
      stuckSeconds: req.body.stuckSeconds,
      crashCount: req.body.crashCount,
      times: req.body.times || 1,
    });
    return res.status(202).json(result);
  });
  return router;
}

module.exports = { createBackendStuckRouter };
