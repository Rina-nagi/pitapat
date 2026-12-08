'use strict';

// routes/roster.js — the local read door for the window roster. Mounted inside
// the agents router, which already gates every route with the server token.
// Every read recomputes from the manager; only the pushed registry holds residence.

const express = require('express');
const homeRoster = require('../lib/homeRoster');
const { appRoster } = require('../lib/roster-row');
const { uncollectedWindows } = require('../lib/uncollected-windows');

function createRosterRouter({ manager, bridged = null }) {
  const router = express.Router();
  router.get('/api/roster', (req, res) => {
    const windows = uncollectedWindows(manager.list());
    res.json({ roster: req.query.group === 'app' ? appRoster(windows) : homeRoster(windows) });
  });

  // A member backend pushes the roster of the windows it hosts. Server token
  // or the device key the home issued to that member; a phone key or a
  // window's scoped token must not invent crew members.
  router.post('/api/group/roster', (req, res) => {
    if (req.mousecrewAuth?.kind !== 'server' && req.mousecrewAuth?.kind !== 'device') {
      return res.status(403).json({ error: 'forbidden' });
    }
    const { device, entries } = req.body || {};
    if (typeof device !== 'string' || !device.trim() || device.length > 128 || /[\0\r\n]/.test(device)) {
      return res.status(400).json({ error: 'device required' });
    }
    if (!Array.isArray(entries) || entries.length > 500) {
      return res.status(400).json({ error: 'entries must be an array of at most 500' });
    }
    try {
      const result = bridged.applyPush(device, entries, req.mousecrewAuth.deviceKeyId);
      return res.json({ ok: true, accepted: result.accepted, rejected: result.rejected, origins: result.origins, relays: result.relays });
    } catch (error) {
      return res.status(error.statusCode || 503).json({ error: error.statusCode ? error.message : '设备钥匙登记未保存' });
    }
  });
  return router;
}

module.exports = { createRosterRouter };
