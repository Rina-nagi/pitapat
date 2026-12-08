'use strict';

const { sameName } = require('./bridged-roster');

function deviceKeyMay(req, { window, mouse, human }) {
  if (req.mousecrewAuth?.kind !== 'device') return true;
  if (human === true) return true;
  try {
    const localNames = req.deviceLocalNames();
    const binding = req.deviceBindings().find(record => record.id === req.mousecrewAuth.deviceKeyId)?.binding;
    const bodyMouse = mouse !== undefined && binding && req.mouseBodies?.view().contains(mouse, binding.device);
    if ((window !== undefined && localNames.some(local => sameName(local, window)))
      || (mouse !== undefined && !bodyMouse && localNames.some(local => sameName(local, mouse)))) return false;
    if (bodyMouse && window === undefined) return true;
    return !!binding && binding.entries.some(entry =>
      (window !== undefined && entry.id === window) || (mouse !== undefined && entry.mouse === mouse));
  } catch {
    return false;
  }
}

module.exports = deviceKeyMay;
