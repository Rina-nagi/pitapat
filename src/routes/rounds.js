'use strict';

const express = require('express');
const deviceKeyMay = require('../lib/device-key-may');
const RetractService = require('../lib/retract-service');
const RetractTraces = require('../lib/retract-traces');
const { createSay } = require('../lib/logbook');

function createRoundsRouter({ manager, store, conversationArchive, logbook, userReports, dbPath, agentBroadcast, sendMessage }) {
  const router = express.Router();
  const traces = new RetractTraces({ manager, store, dbPath, logbook, userReports, say: createSay({ logbook, kind: 'retract' }) });
  const service = new RetractService({ manager, store, archive: conversationArchive, logbook, traces });
  function permitted(req, res, next) {
    if (!deviceKeyMay(req, { window: req.params.id })) return res.status(403).json({ error: 'forbidden' });
    return next();
  }
  router.post(['/api/agent/:id/chat', '/api/agent/:id/shell'], (req, res, next) => {
    if (!manager.get(req.params.id)) return next();
    if (!deviceKeyMay(req, { window: req.params.id })) return res.status(403).json({ error: 'forbidden' });
    if (manager.instances.get(req.params.id)?.retractionActive()) {
      return res.status(409).json({ error: '正在撤回，请稍后再发', code: 'retract_busy' });
    }
    return next();
  });
  router.get('/api/agent/:id/rounds', permitted, (req, res) => {
    if (!manager.get(req.params.id)) return res.status(404).json({ error: '没有这个窗口', code: 'window_not_found' });
    const { from, limit, messageId } = req.query;
    const integer = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
    if ((from === undefined && messageId === undefined) || (from !== undefined && messageId !== undefined) ||
        (limit !== undefined && from === undefined) ||
        (from !== undefined && !integer(from)) || (messageId !== undefined && !integer(messageId)) ||
        (limit !== undefined && (!integer(limit) || Number(limit) > 200))) {
      return res.status(400).json({ error: '查询参数不对', code: 'invalid_query' });
    }
    try {
      if (from !== undefined) return res.json(service.page(req.params.id, Number(from), limit === undefined ? 200 : Number(limit)));
      return res.json(service.one(req.params.id, Number(messageId)));
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.status ? error.message : '查询失败', code: error.status ? error.code : 'rounds_failed' });
    }
  });
  async function remove(req, res, regenerate) {
    try {
      let sent;
      const result = await service.retract(req.params.id, req.body?.messageId, regenerate ? 'regenerate' : 'retract', async removed => {
        agentBroadcast(req.params.id, { type: 'rounds:removed', messageIds: removed.manifest.messageIds });
        if (regenerate) {
          try {
            sent = await sendMessage({ id: req.params.id, cfg: manager.get(req.params.id), message: removed.text, clientMessageId: removed.clientMessageId,
              ...(removed.attachments.length ? { attachments: removed.attachments } : {}) });
          } catch { sent = { ok: false }; }
        }
      });
      const removed = { rounds: result.rounds, messageIds: result.manifest.messageIds };
      if (regenerate && !sent?.ok) return res.status(500).json({ error: '已经撤回，但重新发送失败', code: 'regenerate_send_failed' });
      return res.json(regenerate ? { ok: true, removed } : { ok: true, text: result.text, attachments: result.attachments, removed });
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.status ? error.message : '撤回失败', code: error.status ? error.code : 'retract_failed' });
    }
  }
  router.post('/api/agent/:id/rounds/retract', permitted, (req, res) => remove(req, res, false));
  router.post('/api/agent/:id/rounds/regenerate', permitted, (req, res) => remove(req, res, true));
  return router;
}

module.exports = createRoundsRouter;
