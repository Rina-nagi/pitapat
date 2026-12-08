'use strict';

const express = require('express');
const {
  sameWindowEnv, validateWindowEnv, windowEnvRules,
} = require('../lib/window-env');

function createWindowEnvRouter({ manager, rosterStore, validateConfig }) {
  const router = express.Router();

  function workspaceFor(req, res) {
    const cfg = manager.get(req.params.id);
    if (!cfg) {
      res.status(404).json({ error: '没有这个窗口。' });
      return null;
    }
    if (!cfg.workspace) {
      res.status(400).json({ error: '这个窗口不属于工作区，环境变量挂在工作区上' });
      return null;
    }
    const workspace = rosterStore.workspaces.find(item => item.id === cfg.workspace);
    if (!workspace) {
      res.status(400).json({ error: '这个窗口不属于工作区，环境变量挂在工作区上' });
      return null;
    }
    return workspace;
  }

  router.get('/api/agents/:id/env', (req, res) => {
    const workspace = workspaceFor(req, res);
    if (!workspace) return;
    res.json({ env: { ...(workspace.env || {}) }, rules: windowEnvRules() });
  });

  router.put('/api/agents/:id/env', (req, res) => {
    const workspace = workspaceFor(req, res);
    if (!workspace) return;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'env')) {
      return res.status(400).json({ error: '请提交一份完整的 env 对象。' });
    }
    const error = validateWindowEnv(body.env);
    if (error) return res.status(400).json({ error });
    const env = { ...body.env };
    if (sameWindowEnv(workspace.env, env)) return res.json({ env, restart: [] });

    const nextWorkspaces = rosterStore.workspaces.map((item) => {
      if (item.id !== workspace.id) return item;
      const next = { ...item };
      if (Object.keys(env).length) next.env = env;
      else delete next.env;
      return next;
    });
    const { errors } = validateConfig(rosterStore.roster, nextWorkspaces);
    if (errors.length) return res.status(400).json({ error: errors[0], details: errors });

    const restart = [];
    try {
      rosterStore.commitRoster(rosterStore.roster, nextWorkspaces, (nextAgents) => {
        for (const agent of nextAgents.filter(item => item.workspace === workspace.id)) {
          const result = manager.updateConfig(agent.id, agent, true);
          if (!result) throw new Error('window disappeared');
          restart.push({ id: agent.id, queued: result.queued === true });
        }
      });
    } catch {
      return res.status(500).json({ error: '环境变量未能保存，请重试。' });
    }
    return res.json({ env, restart });
  });

  return router;
}

module.exports = { createWindowEnvRouter };
