const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const avatarPngError = require('../../kit/avatarPng');
const judgeMousecrewWritePath = require('../../kit/core/mousecrew-write/judgeMousecrewWritePath');
const describeMousecrewWriteRefusal = require('../../kit/core/mousecrew-write/describeMousecrewWriteRefusal');

function createWindowAvatarRouter({ manager, avatarTargetFor, say }) {
  const router = express.Router();
  const parseAvatarBody = express.raw({ type: () => true, limit: avatarPngError.MAX_BYTES });

  // Judged again before every write, never remembered: the workspace's .mousecrew (and
  // the avatars level for a window avatar) can turn into a link while the app runs.
  const refuse = (res, cfg, target, verb) => {
    const verdict = judgeMousecrewWritePath(target.workDir, { levels: target.levels });
    if (verdict.ok) return false;
    const why = describeMousecrewWriteRefusal(verdict);
    say('warn', `window avatar not ${verb}: the workspace's ${verdict.at} ${why} (${target.workDir})`, { agent: cfg.id });
    res.status(verdict.why === 'unreadable' ? 500 : 409).json({
      error: `the workspace's ${verdict.at} ${why} — the avatar was not ${verb}`,
      code: 'mousecrew_not_plain_directory',
    });
    return true;
  };

  router.put('/api/agents/:id/avatar', (req, res, next) => {
    parseAvatarBody(req, res, (error) => {
      if (error && error.type === 'entity.too.large') {
        return res.status(400).json({ error: 'avatar must not exceed 1MB' });
      }
      if (error) return next(error);
      return next();
    });
  }, (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local' || !cfg.workDir) {
      return res.status(409).json({ error: 'only local windows can have avatars', code: 'window_not_local' });
    }
    const bytes = req.body;
    const validationError = avatarPngError(bytes);
    if (validationError) return res.status(400).json({ error: validationError });

    const target = avatarTargetFor(cfg);
    if (refuse(res, cfg, target, 'saved')) return;
    fs.mkdirSync(path.dirname(target.file), { recursive: true });
    const temp = `${target.file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, bytes);
      fs.renameSync(temp, target.file);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* absent */ }
      return res.status(500).json({ error: `avatar update failed: ${error.message}` });
    }
    return res.json({ ok: true });
  });

  router.get('/api/agents/:id/avatar', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local' || !cfg.workDir) {
      return res.status(409).json({ error: 'only local windows can have avatars', code: 'window_not_local' });
    }
    const target = avatarTargetFor(cfg).file;
    try {
      return res.type('png').send(fs.readFileSync(target));
    } catch (error) {
      if (error.code === 'ENOENT') return res.status(404).json({ error: 'avatar not found' });
      return res.status(500).json({ error: `avatar read failed: ${error.message}` });
    }
  });

  router.delete('/api/agents/:id/avatar', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local' || !cfg.workDir) {
      return res.status(409).json({ error: 'only local windows can have avatars', code: 'window_not_local' });
    }
    const target = avatarTargetFor(cfg);
    if (refuse(res, cfg, target, 'deleted')) return;
    try {
      fs.rmSync(target.file, { force: true });
      return res.status(204).end();
    } catch (error) {
      return res.status(500).json({ error: `avatar removal failed: ${error.message}` });
    }
  });
  return router;
}

module.exports = { createWindowAvatarRouter };