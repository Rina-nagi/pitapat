'use strict';

const express = require('express');
const { sameBrain, windowBrain } = require('../lib/order-brain');

const BODY_KEYS = new Set(['brain', 'carry']);
const ADD_KEYS = new Set(['brain']);

function failed(res, result) {
  return res.status(result.status).json({
    error: result.error,
    code: result.code,
    ...(result.hidden === undefined ? {} : { hidden: result.hidden }),
  });
}

function createBrainFavoritesRouter({
  favorites, workspaceBrain, brainSwitch, manager, applyWindowSettings, requireToken,
}) {
  const router = express.Router();
  router.use('/api/brain-favorites', requireToken);
  router.use('/api/agents/:id/brain-favorites', requireToken);

  router.get('/api/brain-favorites', async (_req, res) => {
    const stored = favorites.read();
    if (!stored.ok) return failed(res, stored);
    const listed = await workspaceBrain.list();
    if (!listed.ok) return failed(res, listed);
    res.set('Cache-Control', 'no-store');
    return res.json({
      favorites: favorites.visible(stored.favorites, listed.providers),
      candidates: favorites.candidates(listed.providers),
      hidden: favorites.hiddenCount(stored.favorites, listed.providers),
    });
  });

  router.post('/api/brain-favorites', async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !ADD_KEYS.has(key))) {
      return res.status(400).json({ error: 'brain is required', code: 'invalid_request' });
    }
    const added = favorites.add(body.brain);
    if (added.ok) return res.json({ id: added.favorite.id });
    if (added.code !== 'favorites_full') return failed(res, added);
    return res.status(409).json({ error: added.error, code: added.code });
  });

  router.delete('/api/brain-favorites/:id', (req, res) => {
    const removed = favorites.remove(req.params.id);
    if (!removed.ok) return failed(res, removed);
    return res.json({ deleted: removed.id });
  });

  router.post('/api/agents/:id/brain-favorites/switch', async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !BODY_KEYS.has(key)) || !body.brain) {
      return res.status(400).json({ error: 'brain is required', code: 'invalid_request' });
    }
    const id = req.params.id;
    const stored = favorites.read();
    if (!stored.ok) return failed(res, stored);
    const asked = favorites.check(body.brain);
    const target = asked.ok
      ? stored.favorites.find(entry => favorites.keyOf(entry.brain) === favorites.keyOf(asked.brain))
      : null;
    if (!target) return res.status(404).json({ error: 'not_favorite', code: 'not_favorite' });
    const cfg = manager.get(id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    const current = windowBrain(cfg);
    if (sameBrain(current, { ...target.brain, model: current.model })) {
      const result = await applyWindowSettings(id, { model: target.brain.model || '' });
      if (result.status !== 200) return res.status(result.status).json(result.body);
      return res.json({ via: 'settings', ...result.body });
    }
    try {
      const result = await brainSwitch.switchManual(id, {
        ...workspaceBrain.toWindowConfig(target.brain),
        permissions: cfg.permissions,
        effort: cfg.effort || '',
        ...(body.carry ? { carry: body.carry } : {}),
      });
      if (!result.ok) return res.status(result.status).json(result.body);
      return res.json({ ...manager.status()[id],
        brainSwitch: { carried: result.carried, reason: result.reason } });
    } catch (error) {
      manager._say('warn', `常用模型切换失败：${error.message}`, { agent: id });
      return res.status(500).json({ error: 'brain switch failed', code: 'failed' });
    }
  });

  return router;
}

module.exports = { createBrainFavoritesRouter };