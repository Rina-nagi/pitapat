'use strict';

const express = require('express');
const MouseBodies = require('../lib/mouse-bodies');

function createMouseRelayRouter({ bodies, relay, homeBridge, deviceNameForKey, requireToken }) {
  const router = express.Router();
  router.use('/api/mouse-bodies/:mouse/relay', requireToken);
  const run = action => async (req, res) => {
    if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ error: '跨设备接力设置需要后台令牌。' });
    if (!MouseBodies.validMouse(req.params.mouse)) return res.status(400).json({ error: '鼠的身份 id 不对。' });
    try { return await action(req, res); }
    catch (error) { return res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '跨设备接力设置暂时读写不了。' }); }
  };
  router.get('/api/mouse-bodies/:mouse/relay', run(async (req, res) => {
    const mouse = req.params.mouse;
    if (homeBridge?.config?.kind === 'mousecrew') {
      const confirmed = await homeBridge.rosterPush.refresh();
      const projection = confirmed ? homeBridge.rosterPush.relayFor(mouse) : null;
      return res.json({ available: !!confirmed && !projection?.revoked, writable: false,
        enabled: !!projection, copied: !!homeBridge.rosterPush.originFor(mouse), active: projection?.active || null });
    }
    if (bodies.invalid) return res.status(503).json({ error: '鼠的身体登记读不了。' });
    const record = bodies.registration(mouse);
    const active = relay.active(mouse);
    const keyId = active?.device && bodies.bindings().find(held => held.binding?.device === active.device)?.id;
    return res.json({ available: true, writable: true, enabled: relay.enabled(mouse),
      copied: !!record?.devices.length, active, activeDeviceName: keyId ? deviceNameForKey(keyId) : null });
  }));
  router.patch('/api/mouse-bodies/:mouse/relay', run((req, res) => {
    if (homeBridge?.config?.kind === 'mousecrew') return res.status(403).json({ error: '这台改不了，到主设备的工作区设置里改。' });
    if (!req.body || Object.keys(req.body).join(',') !== 'enabled' || typeof req.body.enabled !== 'boolean') {
      return res.status(400).json({ error: '请只提供布尔值 enabled。' });
    }
    const mouse = req.params.mouse, record = bodies.registration(mouse);
    if (req.body.enabled && !record?.devices.length) {
      return res.status(409).json({ error: '要先把这个工作区复制到另一台设备，才能打开。' });
    }
    relay.setEnabled(mouse, req.body.enabled);
    return res.json({ enabled: relay.enabled(mouse), active: relay.active(mouse) });
  }));
  return router;
}

module.exports = createMouseRelayRouter;
