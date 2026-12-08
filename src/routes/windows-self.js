'use strict';

const express = require('express');

function createWindowsSelfRouter({ manager, homeBridge }) {
  const router = express.Router();
  router.get('/api/windows/self', (req, res) => {
    if (req.mousecrewAuth?.kind !== 'scoped' || req.mousecrewAuth.scope !== 'agent-process') {
      return res.status(403).json({ error: 'not_a_window' });
    }
    const window = manager.get(req.mousecrewAgent);
    if (!window) return res.status(403).json({ error: 'not_a_window' });
    const side = window.side ? {
      ...(window.side.parent ? { parent: window.side.parent } : {}),
      parentThread: window.side.parentThread,
      branch: window.side.branch,
    } : null;
    return res.json({ id: window.id, displayName: window.displayName, side });
  });
  router.post('/api/windows/self/dm-sent', (req, res) => {
    if (req.mousecrewAuth?.kind !== 'scoped' || req.mousecrewAuth.scope !== 'agent-process') {
      return res.status(403).json({ error: 'not_a_window' });
    }
    const window = manager.get(req.mousecrewAgent);
    if (!window) return res.status(403).json({ error: 'not_a_window' });
    const mouse = window.workspaceIdentity;
    const names = [mouse?.id, mouse?.name, ...(mouse?.aliases || [])].filter(Boolean);
    if (typeof req.body?.mouse !== 'string'
        || !names.some(name => name.toLowerCase() === req.body.mouse.trim().toLowerCase())) {
      return res.json({ ok: true, recorded: false, reason: 'mouse_mismatch' });
    }
    if (Object.keys(req.body).some(key => key !== 'mouse')) {
      return res.status(400).json({ error: 'bad_field' });
    }
    return res.json(homeBridge ? homeBridge.recordDmSent(window.id)
      : { ok: true, recorded: false, reason: 'home_not_enabled' });
  });
  return router;
}

module.exports = { createWindowsSelfRouter };
