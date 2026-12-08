const express = require('express');

function createDeviceCommandsRouter({ commands, requireToken }) {
  const router = express.Router();
  const run = action => (req, res) => {
    if (req.mousecrewAuth?.kind !== 'device') return res.status(403).json({ error: 'device_key_required' });
    try {
      const device = req.deviceBindings().find(row => row.id === req.mousecrewAuth.deviceKeyId)?.binding?.device;
      return action(req, res, device);
    } catch (error) {
      return res.status(error.statusCode || 500).json({ error: error.statusCode ? error.code : 'command_store_unavailable' });
    }
  };
  router.get('/api/device-commands/next', requireToken, run((req, res, device) => {
    return res.json({ command: device ? commands.next(device) : null });
  }));
  router.post('/api/device-commands/:id/result', requireToken, run((req, res, device) => {
    commands.settle(device, req.params.id, req.body);
    return res.json({ ok: true });
  }));
  return router;
}

module.exports = createDeviceCommandsRouter;
