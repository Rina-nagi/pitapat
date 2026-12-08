'use strict';

const express = require('express');
const { expandTilde } = require('../config');
const workspaceHookView = require('../lib/workspace-hook-view');
const ClaudeHookMoveError = require('../lib/claude-hook-move-error');
const claudeHookPreview = require('../lib/claude-hook-preview');
const ClaudeHookMove = require('../lib/claude-hook-move');

function createWorkspaceHooksRouter({ rosterStore, manager }) {
  const router = express.Router();
  const mover = new ClaudeHookMove(manager);

  function workspace(req, res) {
    const found = rosterStore.workspaces.find(item => item.id === req.params.id);
    if (!found) res.status(404).json({ error: '没有这个工作区。', code: 'workspace_not_found' });
    return found;
  }

  function failed(res, error) {
    if (error instanceof ClaudeHookMoveError) {
      return res.status(error.status).json({ error: error.message, code: error.code, details: error.details });
    }
    return res.status(500).json({ error: 'Hook 暂时处理不了，请重试。', code: 'workspace_hooks_failed' });
  }

  router.get('/api/workspaces/:id/hooks', async (req, res) => {
    const found = workspace(req, res);
    if (!found) return;
    try { return res.json(await workspaceHookView(expandTilde(found.workDir), manager.list())); }
    catch (error) { return failed(res, error); }
  });

  router.get('/api/workspaces/:id/hooks/claude', async (req, res) => {
    const found = workspace(req, res);
    if (!found) return;
    try {
      return res.json(await claudeHookPreview(expandTilde(found.workDir), manager.list().filter(window => window.workspace === found.id)));
    } catch (error) { return failed(res, error); }
  });

  router.post('/api/workspaces/:id/hooks/claude/move', async (req, res) => {
    const found = workspace(req, res);
    if (!found) return;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1
        || typeof body.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(body.fingerprint)) {
      return res.status(400).json({ error: '只接重新查看时拿到的 fingerprint。', code: 'invalid_request' });
    }
    try { return res.json(await mover.move(found.id, expandTilde(found.workDir), body.fingerprint)); }
    catch (error) { return failed(res, error); }
  });

  return router;
}

module.exports = { createWorkspaceHooksRouter };
