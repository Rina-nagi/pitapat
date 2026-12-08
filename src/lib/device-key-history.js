'use strict';

const deviceKeyMay = require('./device-key-may');
const { sameName } = require('./bridged-roster');

function mayRelay(req, manager) {
  if (req.mousecrewAuth?.kind !== 'device') return false;
  try {
    const window = manager.get(req.params.id);
    const mouse = window?.workspaceIdentity?.id;
    const binding = req.deviceBindings().find(record => record.id === req.mousecrewAuth.deviceKeyId)?.binding;
    if (!window || window.id !== req.params.id || window.side || !binding
      || !req.mouseBodies?.view().contains(mouse, binding.device)
      || req.mouseBodies.registration(mouse)?.crossDeviceRelay !== true) return false;
    if (window.bridged && req.deviceLocalNames().some(name => sameName(name, window.id))) return false;
    return window.bridged ? req.mouseBodies.view().contains(mouse, window.bridgedDevice)
      : req.mouseBodies.view().contains(mouse, null);
  } catch { return false; }
}

function mayReadHistory(req, manager) {
  if (deviceKeyMay(req, { window: req.params.id })) return true;
  const route = req.route?.path;
  if (!(req.method === 'GET' && ['/api/agent/:id/history', '/api/agent/:id/attachment'].includes(route)
    || req.method === 'POST' && route === '/api/agent/:id/history/matches')) return false;
  return mayRelay(req, manager);
}

module.exports = mayReadHistory;
module.exports.mayRelay = mayRelay;
