const express = require('express');
const { origin } = require('../lib/device-link-code');

function createDeviceOffersRouter({ offers, requireToken }) {
  const router = express.Router();
  router.post('/api/device-offers', requireToken, (req, res) => {
    if (req.mousecrewAuth?.kind !== 'device') return res.status(403).json({ error: 'forbidden' });
    const body = req.body;
    let address;
    try { address = origin(body?.address); } catch { return res.status(400).json({ error: 'invalid offer' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !['address', 'name', 'viewKey'].includes(key))
        || typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200 || /[\0\r\n]/.test(body.name)
        || typeof body.viewKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.viewKey)) {
      return res.status(400).json({ error: 'invalid offer' });
    }
    res.set('Cache-Control', 'no-store');
    return res.status(201).json(offers.add(req.mousecrewAuth.deviceKeyId,
      { address, name: body.name.trim(), viewKey: body.viewKey }));
  });
  router.get('/api/device-offers', requireToken, (req, res) => {
    if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ error: 'forbidden' });
    res.set('Cache-Control', 'no-store');
    return res.json({ offers: offers.list() });
  });
  router.delete('/api/device-offers/:id', requireToken, (req, res) => {
    if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ error: 'forbidden' });
    res.set('Cache-Control', 'no-store');
    if (!offers.remove(req.params.id)) return res.status(404).json({ error: 'not found' });
    return res.json({ ok: true });
  });
  return router;
}

module.exports = { createDeviceOffersRouter };
