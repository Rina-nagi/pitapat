'use strict';

const express = require('express');

function createMouseFilesRouter({ files, requireToken }) {
  const router = express.Router();
  const run = action => async (req, res) => {
    try {
      files.registered(req.params.mouse);
      if (req.mousecrewAuth.kind === 'device') {
        const binding = req.deviceBindings().find(record => record.id === req.mousecrewAuth.deviceKeyId)?.binding;
        if (!binding || !req.mouseBodies.view().contains(req.params.mouse, binding.device)) {
          return res.status(403).json({ error: '这台设备不是这只鼠的身体或原身。' });
        }
      }
      return res.json(await action(req));
    } catch (error) {
      return res.status(error.statusCode || 500).json({ error: error.code || 'files_unavailable',
        message: error.statusCode ? error.message : '鼠的文件暂时读写不了，请稍后再试。' });
    }
  };
  const input = (req, key) => {
    if (!req.body || Object.keys(req.body).join(',') !== key) {
      throw Object.assign(new Error(`请只提供 ${key} 列表。`), { statusCode: 400, code: 'invalid_request' });
    }
    return req.body[key];
  };
  router.get('/api/mouse-files/:mouse', requireToken, run(req => files.list(req.params.mouse)));
  router.post('/api/mouse-files/:mouse/read', requireToken, run(req => files.read(req.params.mouse, input(req, 'paths'))));
  router.post('/api/mouse-files/:mouse/write', requireToken, run(req => files.write(req.params.mouse, input(req, 'changes'),
    req.mousecrewAuth?.kind === 'device'
      ? req.deviceBindings().find(record => record.id === req.mousecrewAuth.deviceKeyId).binding.device : null)));
  return router;
}

module.exports = createMouseFilesRouter;
