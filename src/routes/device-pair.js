const express = require('express');

function createDevicePairRouter({ pairing, requireToken }) {
  const router = express.Router();
  router.post('/api/device-pair/codes', requireToken, (req, res) => {
    if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ error: 'forbidden' });
    res.set('Cache-Control', 'no-store');
    try { return res.json(pairing.createCode(req.body?.address)); }
    catch (error) {
      if (error instanceof TypeError) return res.status(400).json({ error: 'invalid device address' });
      return res.status(503).json({ error: 'device pairing is unavailable' });
    }
  });
  router.post('/api/device-pair/pair', async (req, res) => {
    const body = req.body;
    try {
      const result = await pairing.pair(body?.code, body?.name);
      res.set('Cache-Control', 'no-store');
      return res.json(result);
    } catch (error) {
      if (error.code === 'invalid_pairing_code') return res.status(401).json({ error: 'invalid pairing code' });
      if (error.code === 'invalid_device_name') return res.status(400).json({ error: 'invalid device name' });
      return res.status(503).json({ error: 'device pairing is unavailable' });
    }
  });
  return router;
}

module.exports = { createDevicePairRouter };
