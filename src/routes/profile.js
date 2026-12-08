const express = require('express');
const readProfile = require('../../kit/profile');
const avatarPngError = require('../../kit/avatarPng');

function createProfileRouter({ profileDirectory, requireToken }) {
  if (typeof profileDirectory !== 'string' || !profileDirectory) {
    throw new TypeError('profile directory is required');
  }
  const router = express.Router();
  const parseAvatarBody = express.raw({ type: () => true, limit: avatarPngError.MAX_BYTES });
  const shape = { includeAvatar: false, includeRevision: true };
  router.get('/api/profile', requireToken, (_req, res, next) => {
    try {
      return res.json(readProfile(profileDirectory, shape));
    } catch (error) {
      return next(error);
    }
  });
  router.get('/api/profile/avatar', requireToken, (_req, res, next) => {
    try {
      const avatar = readProfile.readAvatar(profileDirectory);
      if (avatar === null) return res.status(404).json({ error: 'avatar not found' });
      return res.type('png').send(avatar);
    } catch (error) {
      return next(error);
    }
  });
  router.put('/api/profile/name', requireToken, (req, res) => {
    try {
      return res.json(readProfile.writeProfileName(profileDirectory, req.body?.name));
    } catch (error) {
      if (error instanceof TypeError) return res.status(400).json({ error: error.message });
      return res.status(500).json({ error: `profile update failed: ${error.message}` });
    }
  });
  router.put('/api/profile/avatar', requireToken, (req, res, next) => {
    parseAvatarBody(req, res, (error) => {
      if (error && error.type === 'entity.too.large') {
        return res.status(400).json({ error: 'avatar must not exceed 1MB' });
      }
      if (error) return next(error);
      return next();
    });
  }, (req, res) => {
    try {
      return res.json(readProfile.writeProfileAvatar(profileDirectory, req.body));
    } catch (error) {
      if (error instanceof TypeError) return res.status(400).json({ error: error.message });
      return res.status(500).json({ error: `profile update failed: ${error.message}` });
    }
  });
  return router;
}

module.exports = { createProfileRouter };
