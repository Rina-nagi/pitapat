const express = require('express');

function createDeviceKeysRouter({ deviceKeys, requireToken }) {
  const router = express.Router();
  router.use('/api/device-keys', requireToken, (req, res, next) => {
    if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ error: 'forbidden' });
    res.set('Cache-Control', 'no-store');
    return next();
  });
  router.post('/api/device-keys', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !['name', 'issueId'].includes(key))
        || typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200
        || /[\0\r\n]/.test(body.name)
        || typeof body.issueId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(body.issueId)) {
      return res.status(400).json({ error: 'name (1–200 single-line characters) and issueId (UUID) are required' });
    }
    try { return res.json(deviceKeys.issue(body.name.trim(), body.issueId.toLowerCase())); }
    catch (error) {
      if (error.code === 'already_issued') return res.status(409).json({ error: 'device key already issued' });
      return res.status(503).json({ error: 'device key storage is unavailable' });
    }
  });
  router.get('/api/device-keys', (_req, res) => {
    try { return res.json({ devices: deviceKeys.list() }); }
    catch { return res.status(503).json({ error: 'device key storage is unavailable' }); }
  });
  router.delete('/api/device-keys/:id', (req, res) => {
    try {
      if (!deviceKeys.revoke(req.params.id)) return res.status(404).json({ error: 'device key not found' });
      return res.json({ ok: true });
    } catch { return res.status(503).json({ error: 'device key storage is unavailable' }); }
  });
  return router;
}

module.exports = { createDeviceKeysRouter };
