'use strict';

const express = require('express');
const HomeMove = require('../lib/HomeMove');
const MoveSourceIdentity = require('../lib/MoveSourceIdentity');

const FIELDS = Object.freeze({
  'board/export': ['table', 'after', 'epoch'], 'board/import': ['device', 'epoch', 'batch', 'table', 'items'],
  'board/finish': ['device', 'epoch', 'batch', 'manifest'], 'board/maps': ['device', 'epoch', 'after'],
  'board/mapping': ['epoch', 'batch', 'items'], 'board/commit': ['epoch', 'batch', 'manifest'],
  'group/export': ['after', 'epoch'], 'group/import': ['device', 'epoch', 'items'], 'group/commit': ['epoch', 'manifest'],
  'group/file': ['epoch', 'source', 'attachment', 'offset'],
  'group/file-import': ['device', 'epoch', 'source', 'attachment', 'digest', 'offset', 'data'],
  'custody/export': ['kind', 'scope', 'after', 'device'], 'custody/commit': ['kind', 'scope', 'device', 'expected'],
  'custody/target': ['device', 'workspaceId'],
});
const fail = code => { throw Object.assign(new Error(code), { code }); };

function validate(body, fields, exporting) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) fail('invalid_request');
  if (fields.includes('device') && !MoveSourceIdentity.validDevice(body.device)) {
    if (body.kind !== undefined || !fields.includes('kind')) fail('invalid_request');
  }
  if (fields.includes('epoch') && !(exporting && body.epoch === undefined)
    && !MoveSourceIdentity.validEpoch(body.epoch)) fail('invalid_request');
  if (fields.includes('batch') && (typeof body.batch !== 'string' || !/^[a-f0-9]{64}$/.test(body.batch))) fail('invalid_request');
  if (body.after !== undefined && (!Number.isSafeInteger(body.after) || body.after < 0)) fail('invalid_request');
  for (const key of fields.filter(key => ['manifest', 'expected', 'items'].includes(key))) {
    if (!Object.hasOwn(body, key)) fail('invalid_request');
  }
  for (const manifest of [body.manifest, body.expected].filter(value => value !== undefined)) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) fail('invalid_request');
    const values = Object.hasOwn(manifest, 'count') ? [manifest] : Object.values(manifest);
    if (!values.length || values.some(value => !value || !Number.isSafeInteger(value.count) || value.count < 0 || Object.keys(value).sort().join(',') !== 'count,digest' || typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest))) fail('invalid_request');
  }
}

function createHomeMoveRouter(deps) {
  const router = express.Router(), move = new HomeMove(deps);
  const actions = {
    'board/export': body => move.boardExport(body),
    'board/import': body => move.board.stage(body), 'board/finish': body => move.boardFinish(body),
    'board/maps': body => move.board.ledger.page(body.device, body.after),
    'board/mapping': body => move.boardMapping(body), 'board/commit': body => move.boardCommit(body),
    'group/export': body => move.groupExport(body),
    'group/import': body => move.group.receive(body, move.rewrite(body.device)),
    'group/commit': body => move.groupCommit(body),
    'group/file': body => move.groupFile(body), 'group/file-import': body => move.group.attachments.stage(body),
    'custody/export': body => move.custodyExport(body), 'custody/commit': body => move.custodyCommit(body),
    'custody/target': body => move.custodyTarget(body),
  };
  for (const [route, fields] of Object.entries(FIELDS)) {
    router.post(`/api/home-move/${route}`, deps.requireToken, (req, res) => {
      if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ code: 'forbidden' });
      try {
        if (Object.keys(req.query).length) fail('invalid_request');
        validate(req.body, fields, route.endsWith('/export'));
        const body = fields.includes('device') && fields.includes('epoch') ? move.origin(req.body) : req.body;
        return res.json(actions[route](body));
      } catch (error) {
        const code = error.code || 'home_move_failed';
        const status = code === 'invalid_request' ? 400 : ['count_changed', 'count_mismatch', 'import_conflict', 'not_registered', 'local_window_missing', 'source_changed'].includes(code) ? 409 : code === 'row_too_large' ? 413 : 500;
        return res.status(status).json({ code, error: code === 'local_window_missing'
          ? '本机没有对应窗口，旧家代存原件保留，不再自动重试' : '这类搬迁还没完成，旧家原件保留着，请稍后重试' });
      }
    });
  }
  return router;
}

module.exports = createHomeMoveRouter;
