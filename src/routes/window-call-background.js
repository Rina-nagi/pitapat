'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { atomicWrite } = require('../lib/atomic-file');
const callBackgroundPngError = require('../lib/call-background-png');
const workspaceCallBackgroundPath = require('../lib/workspace-call-background-path');
const judgeMousecrewWritePath = require('../../kit/core/mousecrew-write/judgeMousecrewWritePath');
const describeMousecrewWriteRefusal = require('../../kit/core/mousecrew-write/describeMousecrewWriteRefusal');

const revisionOf = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function createWindowCallBackgroundRouter({ manager, avatarTargetFor, say }) {
  const router = express.Router();
  const parseBody = express.raw({ type: () => true, limit: callBackgroundPngError.MAX_BYTES });
  const ROUTE = '/api/agents/:id/call-background';

  const targetOf = (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) { res.status(404).json({ error: 'unknown agent' }); return null; }
    if (cfg.transport !== 'local' || !cfg.workDir) {
      res.status(409).json({ error: 'only local windows can have a call background', code: 'window_not_local' });
      return null;
    }
    const workDir = avatarTargetFor(cfg).workDir;
    return { cfg, workDir, file: workspaceCallBackgroundPath(workDir) };
  };

  // Judged again before every write, never remembered: .mousecrew can turn into a link while the app runs.
  const refuse = (res, target, verb) => {
    const verdict = judgeMousecrewWritePath(target.workDir, { levels: [] });
    if (verdict.ok) return false;
    const why = describeMousecrewWriteRefusal(verdict);
    say('warn', `call background not ${verb}: the workspace's ${verdict.at} ${why} (${target.workDir})`, { agent: target.cfg.id });
    res.status(verdict.why === 'unreadable' ? 500 : 409).json({
      error: `the workspace's ${verdict.at} ${why} — the call background was not ${verb}`,
      code: 'mousecrew_not_plain_directory',
    });
    return true;
  };

  router.put(ROUTE, (req, res, next) => {
    parseBody(req, res, (error) => {
      if (error && error.type === 'entity.too.large') return res.status(400).json({ error: 'call background must not exceed 8MB' });
      return next(error);
    });
  }, (req, res) => {
    const target = targetOf(req, res);
    if (!target) return;
    const validationError = callBackgroundPngError(req.body);
    if (validationError) return res.status(400).json({ error: validationError });
    if (refuse(res, target, 'saved')) return;
    try {
      fs.mkdirSync(path.dirname(target.file), { recursive: true });
      atomicWrite(fs, target.file, req.body, 0o644);
    } catch (error) {
      return res.status(500).json({ error: `call background update failed: ${error.message}` });
    }
    return res.json({ ok: true, revision: revisionOf(req.body) });
  });

  router.get(ROUTE, (req, res) => {
    const target = targetOf(req, res);
    if (!target) return;
    let bytes;
    try {
      bytes = fs.readFileSync(target.file);
    } catch (error) {
      if (error.code === 'ENOENT') return res.status(404).json({ error: 'call background not found' });
      return res.status(500).json({ error: `call background read failed: ${error.message}` });
    }
    res.set({ ETag: `"${revisionOf(bytes)}"`, 'Cache-Control': 'no-cache' });
    return res.type('png').send(bytes);
  });

  router.delete(ROUTE, (req, res) => {
    const target = targetOf(req, res);
    if (!target || refuse(res, target, 'deleted')) return;
    try {
      fs.rmSync(target.file, { force: true });
      return res.json({ ok: true });
    } catch (error) {
      return res.status(500).json({ error: `call background removal failed: ${error.message}` });
    }
  });
  return router;
}

module.exports = createWindowCallBackgroundRouter;
