'use strict';

const express = require('express');
const deviceKeyMay = require('../lib/device-key-may');
const dmLivesAtHome = require('../lib/dm-lives-at-home');
const searchArchive = require('../../kit/core/recall/searchArchive');
const RecallSearch = require('../../kit/core/recall/RecallSearch');
const conversationScope = require('../../kit/core/conversationArchive/conversationScope');
const { recallCursor, recallEdge } = require('../lib/recall-query');

const KEYS = ['term', 'mine', 'message', 'before', 'page'];
const invalidQuery = res => res.status(400).json({ error: 'invalid_recall_query' });
const invalidCursor = res => res.status(400).json({ error: 'invalid_recall_cursor' });
const PASSED_HOME_REFUSALS = ['invalid_recall_query', 'invalid_recall_cursor'];
const PASSED_HOME_FAILURES = ['archive_unavailable', 'recall_busy'];

function homeFailed(res, error) {
  const status = error.statusCode;
  if (Number.isInteger(status) && status >= 500 && status < 600 && PASSED_HOME_FAILURES.includes(error.upstreamError)) {
    return res.status(status).json({ error: error.upstreamError });
  }
  if (status === 400 && PASSED_HOME_REFUSALS.includes(error.upstreamError)) {
    return res.status(400).json({ error: 'home_rejected', homeError: error.upstreamError });
  }
  if (Number.isInteger(status) && status >= 400 && status < 500) return res.status(status).json({ error: 'home_rejected' });
  return res.status(502).json({ error: 'home_unreachable' });
}

function createHomeRecallRouter({ manager, homeBridge, conversationArchive, search, logbook }) {
  const router = express.Router();

  function observe(res, windowId) {
    const started = Date.now();
    res.once('finish', () => logbook?.append({
      level: 'info', kind: 'home-recall',
      text: `${windowId} status=${res.statusCode} elapsedMs=${Date.now() - started}`,
    }));
  }

  function options(query) {
    if (Object.keys(query).some(key => !KEYS.includes(key))
        || typeof query.term !== 'string' || !query.term.trim()
        || (query.mine !== undefined && query.mine !== '1')
        || (query.message !== undefined && (typeof query.message !== 'string' || !/^[1-9]\d*$/.test(query.message)))
        || (query.before !== undefined && (typeof query.before !== 'string' || query.message !== undefined))
        || (query.page !== undefined && (typeof query.page !== 'string' || !/^-?\d+$/.test(query.page)))
        || (query.page !== undefined && query.message === undefined)) return null;
    const message = query.message === undefined ? null : Number(query.message);
    const page = query.page === undefined ? 0 : Number(query.page);
    if ((message !== null && !Number.isSafeInteger(message)) || !Number.isSafeInteger(page)) return null;
    return { term: query.term.trim(), mine: query.mine === '1', message, before: query.before ?? null, page };
  }

  async function archived(res, cfg, query, home) {
    if (query.before !== null) return invalidCursor(res);
    const output = await searchArchive(conversationArchive.sourceFor(cfg), query.term,
      { mine: query.mine, windowId: cfg.id, open: query.message, page: query.page, home });
    return res.json({ output });
  }

  async function stored(res, scope, cfg, query, home) {
    const ask = { term: query.term, partition: scope.partition, workspaceId: scope.workspaceId,
      window: cfg.id, channel: query.mine ? `dm-${cfg.id}` : null };
    const shown = { commandFlags: query.mine ? ['--mine'] : [], home };
    if (query.message !== null) {
      const hit = await search.recallOpen({ ...ask, id: query.message });
      return res.json({ output: new RecallSearch().renderMessage(query.term, query.message, hit, { ...shown, page: query.page }) });
    }
    const edge = query.before === null ? null : recallEdge(query.before, ask);
    if (query.before !== null && !edge) return invalidCursor(res);
    const result = await search.recall({ ...ask, edge });
    const hits = result.hits.map(hit => ({ ...hit, cursor: recallCursor(ask, hit) }));
    const next = result.next && recallCursor(ask, result.next);
    return res.json({ output: new RecallSearch().renderPage(query.term, { ...result, hits, next }, shown) });
  }

  async function read(res, cfg, query, home) {
    try {
      if (!conversationArchive.ready) return await archived(res, cfg, query, home);
      const scope = conversationScope(cfg);
      if (!scope) return res.status(409).json({ error: 'no_workspace' });
      return await stored(res, scope, cfg, query, home);
    } catch (error) {
      if (error.message === 'no_workspace') return res.status(409).json({ error: 'no_workspace' });
      if (error.code === 'recall_busy') return res.status(503).json({ error: 'recall_busy' });
      return res.status(500).json({ error: 'archive_unavailable' });
    }
  }

  router.get('/api/agent/:id/recall', async (req, res) => {
    const id = req.params.id;
    observe(res, id);
    if (!deviceKeyMay(req, { window: id })) return res.status(403).json({ error: 'forbidden' });
    const cfg = manager.get(id);
    if (!cfg) return res.status(404).json({ error: 'unknown_window' });
    if (!cfg.bridged) return res.status(409).json({ error: 'not_a_bridged_window' });
    const query = options(req.query);
    if (!query) return invalidQuery(res);
    return read(res, cfg, query, true);
  });

  router.get('/api/windows/self/recall', async (req, res) => {
    if (req.mousecrewAuth?.kind !== 'scoped' || req.mousecrewAuth.scope !== 'agent-process') {
      return res.status(403).json({ error: 'not_a_window' });
    }
    const cfg = manager.get(req.mousecrewAgent);
    if (!cfg) return res.status(403).json({ error: 'not_a_window' });
    observe(res, cfg.id);
    const validated = options(req.query);
    if (!validated) return invalidQuery(res);
    if (!dmLivesAtHome(homeBridge?.config?.kind, cfg)) {
      if (cfg.transport !== 'local' || cfg.bridged) return res.status(409).json({ error: 'not_a_local_window' });
      return read(res, cfg, validated, false);
    }
    try {
      const query = new URLSearchParams(req.query);
      const result = await homeBridge.requestData('get', `/api/agent/${encodeURIComponent(cfg.homeIdentity.id)}/recall?${query}`);
      return res.json(result);
    } catch (error) {
      return homeFailed(res, error);
    }
  });

  return router;
}

module.exports = Object.assign(createHomeRecallRouter, { QUERY_KEYS: KEYS });
