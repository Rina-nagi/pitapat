'use strict';

const express = require('express');
const { mayRelay } = require('../lib/device-key-history');

function createRelayHandoffRouter({ manager, relay, requireToken }) {
  const router = express.Router();
  const endpoint = '/api/agent/:id/relay-handoff';
  router.use(endpoint, requireToken);
  const run = action => (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!mayRelay(req, manager)) return res.status(403).json({ error: 'forbidden' });
    try { return action(req, res, manager.get(req.params.id)); }
    catch (error) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.code || error.message });
      return next(error);
    }
  };
  router.get(endpoint, run((req, res, window) => {
    const mouse = window.workspaceIdentity.id;
    return res.json({ ...relay.handoffState(mouse), handoff: relay.latestHandoff(mouse) });
  }));
  router.post(endpoint, run((req, res, window) => {
    const device = req.deviceBindings().find(record => record.id === req.mousecrewAuth.deviceKeyId)?.binding?.device;
    if (!window.bridged || window.bridgedDevice !== device) return res.status(403).json({ error: 'forbidden' });
    const body = req.body;
    if (!body || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'epoch,sinceId,text') {
      return res.status(400).json({ error: '请只提供交接正文、切点和代际。' });
    }
    return res.json(relay.saveHandoff(window.workspaceIdentity.id, { ...body, device, windowId: window.id }));
  }));
  return router;
}

module.exports = createRelayHandoffRouter;
