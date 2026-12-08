'use strict';

const express = require('express');
const { expandTilde } = require('../config');
const { mouseNameOf } = require('../lib/identity');
const { capabilitiesFor, isRunner, runnerKey } = require('../lib/runner-capabilities');
const workspaceDocs = require('../lib/workspace-docs');

function createWorkspaceDocsRouter({ rosterStore, homeFilesSync, mainAgent, workspaceBrain }) {
  const router = express.Router();

  function workspace(req, res) {
    const found = rosterStore.workspaces.find(item => item.id === req.params.id);
    if (!found) {
      res.status(404).json({ error: '没有这个工作区。', code: 'workspace_not_found' });
      return null;
    }
    return found;
  }

  function directory(found) {
    return expandTilde(found.workDir);
  }

  function failed(res, error) {
    if (error instanceof workspaceDocs.WorkspaceDocsError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    if (error.statusCode && error.code) return res.status(error.statusCode).json({ error: error.message, code: error.code });
    return res.status(500).json({ error: '说明书暂时处理不了，请重试。', code: 'workspace_docs_failed' });
  }

  router.get('/api/workspaces/:id/docs-sync', (req, res) => {
    if (!workspace(req, res)) return;
    if (Object.keys(req.query).length) return res.status(400).json({ error: '这个口子不接查询字段。', code: 'invalid_request' });
    try { return res.json(homeFilesSync.status(req.params.id)); }
    catch (error) { return failed(res, error); }
  });

  router.get('/api/workspaces/:id/docs-sync/conflict', async (req, res) => {
    if (!workspace(req, res)) return;
    if (Object.keys(req.query).length !== 1 || typeof req.query.path !== 'string') {
      return res.status(400).json({ error: '请只传一份文件的 path。', code: 'invalid_request' });
    }
    try { return res.json(await homeFilesSync.conflict(req.params.id, req.query.path)); }
    catch (error) { return failed(res, error); }
  });

  router.post('/api/workspaces/:id/docs-sync/resolve', async (req, res) => {
    if (!workspace(req, res)) return;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'keep,path'
      || typeof body.path !== 'string' || !['local', 'home'].includes(body.keep)) {
      return res.status(400).json({ error: '请传 { path, keep: "local" 或 "home" }。', code: 'invalid_request' });
    }
    try { return res.json(await homeFilesSync.resolve(req.params.id, body.path, body.keep)); }
    catch (error) { return failed(res, error); }
  });

  function currentMainAgent() {
    const id = mainAgent.read().workspace;
    if (!id) return null;
    const found = rosterStore.workspaces.find(item => item.id === id);
    return { workspace: id, name: found ? mouseNameOf(found) : id };
  }

  function readsClaudeDocs(runner) {
    const name = runnerKey(runner);
    return isRunner(name) && capabilitiesFor(name).claudeDocs;
  }

  // 收起来的副窗也算：叫回来还是原来的模型。别处的窗口不在这台拼提示词，不算。
  function usesClaude(found) {
    const brain = workspaceBrain.read(found.id, { logInvalid: false });
    return (brain !== null && readsClaudeDocs(brain.runner))
      || rosterStore.roster.some(window => window.workspace === found.id
        && (window.transport || 'local') === 'local' && readsClaudeDocs(window.runner));
  }

  router.get('/api/workspaces/:id/docs', (req, res) => {
    const found = workspace(req, res);
    if (!found) return;
    try {
      return res.json({ ...workspaceDocs.status(directory(found)), mainAgent: currentMainAgent(), usesClaude: usesClaude(found) });
    } catch (error) {
      return failed(res, error);
    }
  });

  router.put('/api/workspaces/:id/docs/mainAgentInclude', (req, res) => {
    const found = workspace(req, res);
    if (!found) return;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).length !== 1 || typeof body.include !== 'boolean') {
      return res.status(400).json({ error: '请只传 { include: true 或 false }。', code: 'invalid_request' });
    }
    try {
      return res.json(workspaceDocs.setMainAgentIncluded(directory(found), body.include));
    } catch (error) {
      return failed(res, error);
    }
  });

  router.get('/api/workspaces/:id/docs/:key', (req, res) => {
    const found = workspace(req, res);
    if (!found) return;
    try {
      return res.json(workspaceDocs.read(directory(found), req.params.key, {
        source: req.query.source === undefined ? 'workspace' : req.query.source,
      }));
    } catch (error) {
      return failed(res, error);
    }
  });

  router.put('/api/workspaces/:id/docs/:key', (req, res) => {
    const found = workspace(req, res);
    if (!found) return;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'content')) {
      return res.status(400).json({ error: '请只传 { content }。', code: 'invalid_request' });
    }
    try {
      const value = workspaceDocs.write(directory(found), req.params.key, body.content);
      homeFilesSync?.changed(found.id, null);
      return res.json(value);
    } catch (error) {
      return failed(res, error);
    }
  });

  router.delete('/api/workspaces/:id/docs/:key', (req, res) => {
    const found = workspace(req, res);
    if (!found) return;
    try {
      const value = workspaceDocs.clear(directory(found), req.params.key);
      homeFilesSync?.changed(found.id, null);
      return res.json(value);
    } catch (error) {
      return failed(res, error);
    }
  });

  return router;
}

module.exports = { createWorkspaceDocsRouter };
