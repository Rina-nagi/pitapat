'use strict';

const express = require('express');
const { checkedBrain, mainAgentGate } = require('../lib/order-brain');
const { isUserAuth } = require('../lib/order-roles');

function createWorkspaceFallbackRouter({ manager, mainAgent, identity, workspaceBrain, fallback, swaps }) {
  const router = express.Router();
  const route = handler => async (req, res) => {
    if (!isUserAuth(req.mousecrewAuth?.kind) && !mainAgentGate(req, res, { mainAgent, manager })) return;
    try { return await handler(req, res); }
    catch { return res.status(500).json({ error: '备用模型工具暂时用不了' }); }
  };
  router.get('/api/main-agent/workspaces/:workspace/fallback', route((req, res) => {
    const id = identity.workTargetOf(req.params.workspace)?.workspaceId;
    if (!id) return res.status(404).json({ error: 'unknown or ambiguous workspace' });
    return res.json({ workspace: id, fallback: fallback.read(id),
      swaps: swaps.read().swaps.filter(row => row.workspace === id).map(row => ({
        provider: row.provider, resetsAt: row.resetsAt, fallback: row.fallback.brain,
        windows: Object.entries(row.windows).map(([agent, window]) => ({
          agent, state: window.state, ...swaps.windowBrains(window),
          ...(window.state === 'failed' ? { reason: window.reason } : {}),
        })),
      })) });
  }));
  router.put('/api/main-agent/workspaces/:workspace/fallback', route(async (req, res) => {
    const body = req.body || {};
    if ((body.clear === true) === Object.hasOwn(body, 'brain')) {
      return res.status(400).json({ error: 'send brain or clear, not both' });
    }
    const id = identity.workTargetOf(req.params.workspace)?.workspaceId;
    if (!id) return res.status(404).json({ error: 'unknown or ambiguous workspace' });
    let value = null;
    if (body.clear !== true) {
      const checked = await checkedBrain(req, res, workspaceBrain);
      if (!checked) return;
      value = { brain: checked.brain, at: body.at };
    }
    const result = fallback.write(id, value);
    return res.status(result.status).json(result);
  }));
  return router;
}

module.exports = { createWorkspaceFallbackRouter };
