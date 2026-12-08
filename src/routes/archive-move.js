'use strict';

const express = require('express');
const ConversationRepository = require('../lib/ConversationRepository');
const MovedHistory = require('../lib/MovedConversationHistory');
const conversationScope = require('../../kit/core/conversationArchive/conversationScope');
const MemberArchiveMove = require('../lib/MemberArchiveMove');
const HomeMoveTarget = require('../lib/HomeMoveTarget');
const { pairKey, decodePairKey } = require('../lib/home-dm-matches');
const { REQUEST_BYTES } = require('../lib/dm-attachments');

const ERRORS = Object.freeze({
  invalid_request: [400, '这次原话搬迁请求不完整，本机原件没有动'],
  not_registered: [409, '家里还没有这台设备的那扇窗口，等名册连上后再试'],
  local_window_missing: [409, '本机没有对应窗口，旧家代存原件保留，不再自动重试'],
  no_workspace: [409, '家里那扇窗口还没有工作区，原话没有写入'],
  not_a_home_window: [409, '这扇窗口的私聊不住家，原话没有搬动'],
  archive_not_ready: [409, '原话库还没准备好，本机原件没有动'],
  import_conflict: [409, '家里已收下的同一条原话发生变化，本机原件没有动'],
  count_changed: [409, '本机原话数量或内容有变化，没有挪开，请重试'],
  row_too_large: [413, '这条原话超过一次搬迁的上限，本机原件没有动'],
});

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function text(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1000;
}

function validLine(line) {
  const entry = line?.entry;
  if (!entry || Array.isArray(entry) || !text(line.homeIdentityId)
      || !Number.isSafeInteger(entry.messageId) || entry.messageId < 1
      || !text(entry.windowId) || !text(entry.at) || !Number.isFinite(Date.parse(entry.at))
      || !text(entry.speaker) || typeof entry.content !== 'string' || !text(entry.source)
      || (entry.truncated !== undefined && entry.truncated !== true)
      || !(entry.localSessionId == null || text(entry.localSessionId))) return false;
  if (Object.hasOwn(entry, 'model') && (!text(entry.brain) || !(entry.model === null || text(entry.model)))) return false;
  const pair = decodePairKey(line.pairKey);
  return line.pairKey === null || (pair && pair.role === (Object.hasOwn(entry, 'model') ? 'assistant' : 'user'));
}

function createArchiveMoveRouter({ manager, homeBridge, conversationArchive, requireToken, ...moveDeps }) {
  const router = express.Router();
  if (moveDeps.store) router.use(require('./home-move')({ manager, homeBridge, conversationArchive, requireToken, ...moveDeps }));
  const repository = conversationArchive.repository;
  const machineIdentity = moveDeps.directory ? new (require('../lib/machine-identity'))({ directory: moveDeps.directory }) : null;
  const member = new MemberArchiveMove({ manager, homeBridge, conversationArchive });
  const targets = new HomeMoveTarget({ manager, directory: moveDeps.directory });
  const handle = action => (req, res) => {
    if (req.mousecrewAuth?.kind !== 'server'
        && !(req.mousecrewAuth?.kind === 'device' && req.path === '/api/archive-move/import'))
      return res.status(403).json({ code: 'forbidden', error: '原话搬迁只认这台后台的钥匙，设备钥匙只能送自己的原话进家' });
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.query).length) fail('invalid_request');
      return res.json(action(req.body, req));
    } catch (error) {
      const code = Object.hasOwn(ERRORS, error.code) ? error.code : 'archive_move_failed';
      const [status, message] = ERRORS[code] || [500, '原话还没搬完，本机原件保留着，请稍后重试'];
      return res.status(status).json({ code, error: message });
    }
  };
  router.post('/api/archive-move/matches', requireToken, (req, res) => {
    if (req.mousecrewAuth?.kind !== 'device') return res.status(403).json({ code: 'forbidden', error: '只认已绑定的设备钥匙' });
    try {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(req.query).length
          || Object.keys(body).sort().join(',') !== 'homeIdentityId,rows' || !text(body.homeIdentityId)
          || !Array.isArray(body.rows) || body.rows.length > ConversationRepository.MOVE_LIMIT
          || !body.rows.every(item => item && Object.keys(item).sort().join(',') === 'messageId,projection'
            && Number.isSafeInteger(item.messageId) && item.messageId > 0
            && typeof item.projection === 'string' && item.projection.length > 0 && item.projection.length <= REQUEST_BYTES))
        return res.status(400).json({ code: 'invalid_request', error: ERRORS.invalid_request[1] });
      const binding = req.deviceBindings().find(record => record.id === req.mousecrewAuth.deviceKeyId)?.binding;
      const window = manager.get(body.homeIdentityId);
      if (!binding?.entries.some(entry => entry.id === body.homeIdentityId)
          || !window?.bridged || window.bridgedDevice !== binding.device)
        return res.status(403).json({ code: 'forbidden', error: '只能核对这台自己窗口的原话' });
      const matches = repository.matchMoved(binding.device, window.id, body.rows);
      return res.set(MovedHistory.SOURCE_HEADER, MovedHistory.SOURCE_VERSION).json(matches);
    } catch {
      return res.status(500).json({ code: 'archive_move_failed', error: '家里暂时核对不了原话，请稍后再试' });
    }
  });
  router.post('/api/archive-move/export', requireToken, handle(body => {
    const kind = homeBridge?.config?.kind ?? null;
    if (kind !== 'mousecrew') return { kind, device: machineIdentity?.read() ?? null, windows: [] };
    const device = homeBridge.rosterDevice();
    if (!text(device)) fail('invalid_request');
    if (body.identityOnly === true) return { kind, device, windows: [] };
    if (body.windowId === undefined) {
      const windows = member.windows().map(window =>
        ({ ...member.manifest(window.id), name: window.displayName || window.id }));
      return { kind, device, windows };
    }
    if (!text(body.windowId) || !Number.isSafeInteger(body.after) || body.after < 0) fail('invalid_request');
    return { device, ...member.page(body.windowId, body.after, { device, rows: [] }) };
  }));
  router.post('/api/archive-move/import', requireToken, handle((body, req) => {
    const fromDevice = req.mousecrewAuth.kind === 'device';
    if (fromDevice && targets.local(body.device)) fail('not_registered');
    if (fromDevice && Object.keys(body).join(',') !== 'rows') fail('invalid_request');
    const binding = fromDevice
      ? req.deviceBindings().find(record => record.id === req.mousecrewAuth.deviceKeyId)?.binding : null;
    if (fromDevice && !text(binding?.device)) fail('not_registered');
    const device = fromDevice ? binding.device : body.device;
    if (!text(device) || !Array.isArray(body.rows) || body.rows.length > ConversationRepository.MOVE_LIMIT
        || !body.rows.every(validLine)) fail('invalid_request');
    const items = body.rows.map(line => {
      const window = targets.window(device, line.homeIdentityId);
      if (fromDevice && (!window?.bridged || !binding.entries.some(entry => entry.id === line.homeIdentityId))) fail('not_registered');
      if (!window) fail(!fromDevice && targets.local(device) ? 'local_window_missing' : 'not_registered');
      const scope = conversationScope(window);
      if (!scope) fail('no_workspace');
      if (!repository.validMove(line, window)) fail('invalid_request');
      return { line, window, scope };
    });
    return repository.importMoved(device, items, pairKey, decodePairKey);
  }));
  router.post('/api/archive-move/commit', requireToken, handle(body => {
    if (!text(body.windowId) || !Number.isSafeInteger(body.count) || body.count < 0
        || typeof body.digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.digest)) fail('invalid_request');
    return member.commit(body.windowId, body);
  }));
  return router;
}

module.exports = createArchiveMoveRouter;
