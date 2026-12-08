const express = require('express');
const { readDeviceResources } = require('../lib/device-resources');
const { readHostPrerequisites } = require('../lib/host-prerequisites');

function sendError(res, error) {
  const status = error.statusCode || 500;
  return res.status(status).json({ error: error.code && status !== 500 ? error.code : error.message });
}

function createServicesRouter({ services, requireToken, directory, readResources = () => readDeviceResources({ directory }), readPrerequisites = readHostPrerequisites }) {
  const router = express.Router();
  router.use('/api/services', requireToken);

  router.get('/api/device/resources', requireToken, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.json(readResources());
  });

  router.get('/api/device/prerequisites', requireToken, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.json(await readPrerequisites());
  });

  router.get('/api/services', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try { return res.json(await services.list()); }
    catch (error) { return sendError(res, error); }
  });

  router.get('/api/services/:id/logs', (req, res) => {
    let lines = 200;
    if (req.query.lines !== undefined) {
      if (Array.isArray(req.query.lines) || !/^\d+$/.test(req.query.lines) || Number(req.query.lines) < 1) {
        return res.status(400).json({ error: 'lines must be a positive integer' });
      }
      lines = Math.min(2000, Number(req.query.lines));
    }
    try { return res.json(services.logs(req.params.id, lines)); }
    catch (error) { return sendError(res, error); }
  });

  router.post('/api/services/:id/restart', async (req, res) => {
    try { return res.json(await services.restart(req.params.id)); }
    catch (error) { return sendError(res, error); }
  });

  return router;
}

module.exports = { createServicesRouter };
