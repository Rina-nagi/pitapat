'use strict';

const express = require('express');
const conversationScope = require('../../kit/core/conversationArchive/conversationScope');
const searchEntries = require('../../kit/core/memory/searchEntries');
const deviceKeyMay = require('../lib/device-key-may');
const memoryErrorResponse = require('../lib/memory-error-response');
const MemoryMove = require('../lib/MemoryMove');
const homeMemoryMove = require('../lib/home-memory-move');
const HomeMoveTarget = require('../lib/HomeMoveTarget');

const FIELDS = {
  add: ['items'], search: ['query'],
  recall: ['message', 'dmId', 'localSessionId', 'sessionStartedAt'],
  list: ['q', 'status', 'cursor', 'limit', 'ids'], 'recall-log': ['limit'],
  update: ['id', 'patch'], remove: ['id'], approve: ['id'], import: ['items', 'dryRun'],
  move: ['phase', 'batch', 'items', 'device', 'origin'],
};

function validBody(action, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !FIELDS[action].includes(key))) return false;
  if (action === 'move') return true;
  if (action === 'add') return Array.isArray(body.items) && body.items.length > 0 && body.items.length <= 5
    && body.items.every(item => item && typeof item === 'object' && !Array.isArray(item)
      && typeof item.quote === 'string' && !!item.quote.trim());
  if (action === 'search') return typeof body.query === 'string' && !!body.query.trim() && [...body.query].length <= 50;
  if (action === 'list') return Object.values(body).every(value => typeof value === 'string');
  if (action === 'recall-log') return Number.isSafeInteger(body.limit) && body.limit >= 1 && body.limit <= 200;
  if (action === 'import') return Array.isArray(body.items) && body.items.length <= 2000
    && body.items.every(item => item && typeof item === 'object' && !Array.isArray(item))
    && typeof body.dryRun === 'boolean';
  if (['update', 'remove', 'approve'].includes(action)) return Number.isSafeInteger(body.id) && body.id > 0
    && (action !== 'update' || (body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)));
  return typeof body.message === 'string' && typeof body.dmId === 'string' && !!body.dmId
    && (body.localSessionId === null || (typeof body.localSessionId === 'string' && !!body.localSessionId))
    && (body.sessionStartedAt === null || (typeof body.sessionStartedAt === 'string'
      && Number.isFinite(Date.parse(body.sessionStartedAt))));
}

function createHomeMemoryRouter({ manager, memory, memoryRecall, repository, requireToken, directory }) {
  const router = express.Router(), move = new MemoryMove(memory), targets = new HomeMoveTarget({ manager, directory });

  async function recallFor(cfg, scope, body, res) {
    const row = repository.findUserDm(scope, body.dmId);
    if (!row) return res.status(404).json({ error: 'unknown_dm' });
    const runtime = { cfg, localSessionId: body.localSessionId, ensureLocalSession: () => body.localSessionId };
    const recall = { runtime, caller: 'dm:home', message: body.message,
      messageId: row.id, messageAt: row.ts, sessionStartedAt: body.sessionStartedAt };
    const prepared = await memoryRecall.prepare(recall);
    if (res.destroyed) return;
    return res.json({ prefix: memoryRecall.prefix(recall, prepared) });
  }

  router.post('/api/agent/:id/memory/:action', requireToken, async (req, res) => {
    if (!Object.hasOwn(FIELDS, req.params.action)) return res.status(404).json({ error: 'unknown_memory_action' });
    if (!deviceKeyMay(req, { window: req.params.id })) return res.status(403).json({ error: 'forbidden' });
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown_window' });
    try {
      const localMove = !cfg.bridged && req.params.action === 'move' && req.mousecrewAuth?.kind === 'server'
        && Object.hasOwn(req.body ?? {}, 'origin') && targets.window(req.body?.device, cfg.id) === cfg;
      if (!cfg.bridged && !localMove) return res.status(409).json({ error: 'not_a_bridged_window' });
      if (Object.keys(req.query).length || !validBody(req.params.action, req.body)) {
        return res.status(400).json({ error: 'invalid_request' });
      }
      const scope = conversationScope(cfg);
      if (!scope) return res.status(409).json({ error: 'invalid_window_scope' });
      if (req.params.action === 'move') return homeMemoryMove(move, req, res, cfg, scope, cfg.bridged ? cfg.bridgedDevice : req.body.device);
      if (req.params.action === 'add') return res.json({ results: memory.write(scope, req.body.items, { source: 'hand' }) });
      if (req.params.action === 'search') return res.json({ entries: searchEntries(memory.list(scope), req.body.query) });
      if (req.params.action === 'list') return res.json(memory.listPage(scope, req.body));
      if (req.params.action === 'recall-log') return res.json({ rounds: memoryRecall.list(scope, req.body.limit) });
      if (req.params.action === 'import') {
        return res.json({ results: memory.write(scope, req.body.items, { source: 'import', dryRun: req.body.dryRun }) });
      }
      if (['update', 'remove', 'approve'].includes(req.params.action)) {
        const result = memory[req.params.action](scope, req.body.id, req.body.patch);
        if (!result) return res.status(404).json({ code: 'unknown_memory', error: '这条记忆不在了。' });
        return res.json(req.params.action === 'update' ? result
          : req.params.action === 'remove' ? { deleted: req.body.id } : { entry: result });
      }
      return await recallFor(cfg, scope, req.body, res);
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        const problem = memoryErrorResponse(error);
        if (problem) return res.status(problem.status).json(problem.body);
        return res.status(500).json({ error: 'memory_unavailable' });
      }
    }
  });
  return router;
}

module.exports = createHomeMemoryRouter;
