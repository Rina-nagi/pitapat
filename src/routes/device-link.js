const express = require('express');

const tailnetMessage = require('../../kit/core/tailnet/tailnetMessage');

const STATUS = { invalid_code: 401, invalid_name: 400, unreachable: 503, local_unavailable: 503, write_failed: 503,
  delete_failed: 503, busy: 409, already_configured: 409, leave_incomplete: 409,
  existing_key: 409, main_device: 409, own_code: 409, files_changed: 409, not_linked: 409,
  invalid_address: 400, rejoin_required: 409, revoked: 401 };
const TAILNET_STATUS = 503;

function deviceLinkErrorCode(error) {
  return Object.hasOwn(STATUS, error.code) ? error.code
    : tailnetMessage(error.code) ? error.code : 'unreachable';
}

function createDeviceLinkRouter({ link, requireToken }) {
  const router = express.Router();
  router.use('/api/device-link', requireToken, (req, res, next) => {
    if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ error: 'forbidden' });
    res.set('Cache-Control', 'no-store');
    return next();
  });
  const run = action => async (req, res) => {
    try { return res.json(await action(req)); }
    catch (error) {
      const code = deviceLinkErrorCode(error);
      const status = Object.hasOwn(STATUS, code) ? STATUS[code] : TAILNET_STATUS;
      const file = ['key', 'record', 'config'].includes(error.file) ? error.file : null;
      return res.status(status).json({ error: code, ...(file ? { file } : {}) });
    }
  };
  router.get('/api/device-link', run(() => link.status()));
  router.get('/api/device-link/connection', run(() => link.connection()));
  router.post('/api/device-link/join', run(req => link.join(req.body?.linkCode, req.body?.name)));
  router.post('/api/device-link/leave', run(() => link.leave()));
  router.post('/api/device-link/offer', run(req => link.offer(req.body?.address)));
  return router;
}

module.exports = { createDeviceLinkRouter, STATUS, deviceLinkErrorCode };
