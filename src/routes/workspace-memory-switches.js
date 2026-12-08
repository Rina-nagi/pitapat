'use strict';

const express = require('express');
const archiveLocality = require('../lib/archive-locality');
const { createWorkspaceMemorySwitches } = require('../lib/workspace-memory-switches');

function createWorkspaceMemorySwitchesRouter({ rosterStore, manager, homeBridge, switches }) {
  const router = express.Router();
  const store = switches || createWorkspaceMemorySwitches({ rosterStore, manager });

  // 只判窗口在不在这台；两边的回包人话各写各的。
  const blocked = (res, id) => {
    const code = archiveLocality(homeBridge?.config?.kind,
      manager.list().filter((window) => window.workspace === id));
    if (code === 'not_local') {
      res.status(409).json({ code, error: '这个工作区有窗口不在本机，这台改不了记忆库开关。' });
      return true;
    }
    return false;
  };

  const unknown = (res) => res.status(404).json({ error: '这个工作区已不在列表里。' });

  router.get('/api/workspaces/:id/memory-switches', (req, res) => {
    const value = store.read(req.params.id);
    if (!value) return unknown(res);
    if (blocked(res, req.params.id)) return;
    return res.json({ workspace: req.params.id, ...value });
  });

  router.put('/api/workspaces/:id/memory-switches', (req, res) => {
    if (!store.read(req.params.id)) return unknown(res);
    if (blocked(res, req.params.id)) return;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: '正文要是一个对象。' });
    }
    const keys = Object.keys(body);
    if (!keys.length) return res.status(400).json({ error: '至少给一个开关。' });
    for (const key of keys) {
      if (!['library', 'recall'].includes(key)) return res.status(400).json({ error: `正文里不许有「${key}」。` });
      if (typeof body[key] !== 'boolean') return res.status(400).json({ error: `「${key}」要是 true 或 false。` });
    }
    const result = store.write(req.params.id, body);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    const { status: _status, ok: _ok, ...shape } = result;
    return res.json(shape);
  });

  return router;
}

module.exports = { createWorkspaceMemorySwitchesRouter };