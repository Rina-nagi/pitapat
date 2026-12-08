'use strict';

const express = require('express');
const MemberMemoryMove = require('../lib/MemberMemoryMove');
const { digest } = require('../lib/MemoryMoveShape');
const { positive, fail } = require('../../kit/core/memory/MemoryMoveTransfer');

function createMemoryMoveRouter({ manager, memory, homeBridge, requireToken }) {
  const router = express.Router();
  const member = new MemberMemoryMove({ manager, memory, homeBridge });
  const handle = action => (req, res) => {
    if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ code: 'forbidden' });
    try {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(req.query).length) fail('invalid_request');
      return res.json(action(body));
    } catch (error) {
      const code = error.code || 'memory_move_failed';
      return res.status(code === 'invalid_request' ? 400 : ['count_changed', 'not_a_home_window', 'no_workspace'].includes(code) ? 409 : 500)
        .json({ code, error: '记忆还没搬完，本机原件保留着，请稍后重试' });
    }
  };
  router.post('/api/memory-move/export', requireToken, handle(body => {
    if (homeBridge?.config?.kind !== 'mousecrew') return { kind: homeBridge?.config?.kind ?? null, windows: [] };
    if (!Object.keys(body).length) return { kind: 'mousecrew', windows: member.windows().map(window => member.manifest(window.id)) };
    if (Object.keys(body).sort().join(',') !== 'after,windowId' || typeof body.windowId !== 'string'
        || !Number.isSafeInteger(body.after) || body.after < 0) fail('invalid_request');
    return member.page(body.windowId, body.after);
  }));
  router.post('/api/memory-move/commit', requireToken, handle(body => {
    if (Object.keys(body).sort().join(',') !== 'count,digest,windowId' || typeof body.windowId !== 'string'
        || !(positive(body.count) || body.count === 0) || !digest(body.digest)) fail('invalid_request');
    return member.commit(body.windowId, body);
  }));
  return router;
}

module.exports = createMemoryMoveRouter;
