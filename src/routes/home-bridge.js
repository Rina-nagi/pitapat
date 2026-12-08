const express = require('express');

function createHomeBridgeRouter({ homeBridge, requireToken }) {
  const router = express.Router();
  router.post('/api/home-bridge/retry', requireToken, (req, res) => {
    if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ error: 'forbidden' });
    if (!homeBridge) return res.status(409).json({ error: 'home bridge is not enabled' });
    homeBridge.retry();
    return res.json({ ok: true });
  });
  return router;
}

module.exports = { createHomeBridgeRouter };
