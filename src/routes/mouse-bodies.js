'use strict';

const express = require('express');
const MouseBodies = require('../lib/mouse-bodies');

function createMouseBodiesRouter({ bodies, origins, requireToken }) {
  const router = express.Router();
  const run = action => (req, res) => {
    try { return action(req, res); }
    catch (error) {
      return res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '鼠的身体登记暂时读写不了。' });
    }
  };
  router.get('/api/mouse-bodies', requireToken, run((req, res) => res.json(bodies.list(req.query))));
  router.post('/api/mouse-bodies', requireToken, run((req, res) => {
    const { mouse, device } = req.body || {};
    if (!req.body || Object.keys(req.body).sort().join(',') !== 'device,mouse'
      || !MouseBodies.validMouse(mouse) || !MouseBodies.validDevice(device)) {
      return res.status(400).json({ error: '请提供鼠的身份 id 和成员设备台号。' });
    }
    return res.json({ mouse: bodies.add(mouse, device) });
  }));
  router.post('/api/mouse-bodies/origin', requireToken, run((req, res) => {
    if (req.mousecrewAuth.kind !== 'server') return res.status(403).json({ error: '换原身需要后台令牌。' });
    const { mouse, workspaceId, device } = req.body || {};
    if (!req.body || Object.keys(req.body).sort().join(',') !== 'device,mouse,workspaceId'
      || !MouseBodies.validMouse(mouse) || !MouseBodies.validDevice(device)
      || typeof workspaceId !== 'string' || !workspaceId.trim())
      return res.status(400).json({ error: '请只提供鼠的身份id、目标工作区workspaceId和来源台号device。' });
    return res.json(origins.change(mouse, workspaceId, device));
  }));
  router.delete('/api/mouse-bodies/:mouse/:device', requireToken, run((req, res) => {
    if (!MouseBodies.validMouse(req.params.mouse) || !MouseBodies.validDevice(req.params.device)) {
      return res.status(400).json({ error: '鼠的身份 id 或设备台号不对。' });
    }
    if (!bodies.remove(req.params.mouse, req.params.device)) return res.status(404).json({ error: '这台不是这只鼠登记的身体。' });
    return res.json({ ok: true });
  }));
  return router;
}

module.exports = createMouseBodiesRouter;
