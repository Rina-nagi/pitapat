'use strict';

const { validBody } = require('./MemoryMoveShape');
const MoveSourceIdentity = require('./MoveSourceIdentity');

function homeMemoryMove(move, req, res, cfg, scope, device) {
  if (!['server', 'device'].includes(req.mousecrewAuth?.kind)) return res.status(403).json({ code: 'forbidden' });
  if (req.mousecrewAuth.kind === 'device') {
    const binding = req.deviceBindings().find(record => record.id === req.mousecrewAuth.deviceKeyId)?.binding;
    if (!binding || cfg.bridgedDevice !== binding.device) return res.status(403).json({ code: 'forbidden' });
  }
  const forwarded = Object.hasOwn(req.body, 'origin');
  if (forwarded && req.mousecrewAuth.kind !== 'server') return res.status(403).json({ code: 'forbidden' });
  if (req.body.device !== undefined && (req.mousecrewAuth.kind !== 'server' || req.body.device !== device))
    return res.status(409).json({ code: 'not_registered' });
  if (!validBody(req.body) || (forwarded && !MoveSourceIdentity.validOrigin(req.body.origin)))
    return res.status(400).json({ code: 'invalid_request' });
  try {
    const source = forwarded ? MoveSourceIdentity.origin(req.body.origin.device, req.body.origin.epoch) : device;
    return res.json(move.accept(source, scope, req.body));
  } catch (error) {
    const conflict = error.code === 'import_conflict';
    return res.status(conflict ? 409 : 500).json({ code: conflict ? error.code : 'memory_move_failed',
      error: conflict ? '家里已收下的记忆发生变化，本机原件没有动' : '记忆暂时搬不了，本机原件保留着' });
  }
}

module.exports = homeMemoryMove;
