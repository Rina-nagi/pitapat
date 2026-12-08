const express = require('express');
const path = require('node:path');
const FileBrowser = require('../lib/file-browser');
const { isHomeAttachment } = require('../lib/home-dm-attachments');

function setImageHeaders(res, mimeType) {
  res.set('Content-Type', mimeType);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', "default-src 'none'; sandbox");
}

function createFilesRouter({ files, requireToken, readHomeAttachment }) {
  const router = express.Router();
  router.use('/api/files', requireToken);

  const respond = (res, action) => {
    try {
      return res.json(action());
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
      });
    }
  };

  router.get('/api/files/locations', (_req, res) => respond(res, () => ({
    locations: files.locations(),
  })));

  router.get('/api/files/directory', (req, res) => respond(res, () => (
    files.list(req.query.location, req.query.path || '')
  )));

  router.get('/api/files/file', async (req, res) => {
    const location = req.query.location, requested = req.query.path || '';
    if (readHomeAttachment && typeof location === 'string' && location.startsWith('upload:')
        && isHomeAttachment(requested)) {
      try {
        const { bytes, name } = await readHomeAttachment(location.slice('upload:'.length), requested);
        return res.json(FileBrowser.formatFile({ location, requested, name, bytes, size: bytes.length,
          modifiedAt: null, extension: path.extname(name).toLowerCase() }));
      } catch {
        return res.status(404).json({ error: '附件现在读不到，请稍后再试。' });
      }
    }
    return respond(res, () => files.read(location, requested));
  });

  router.get('/api/files/image', (req, res) => {
    try {
      const image = files.readImage(req.query.location, req.query.path || '');
      setImageHeaders(res, image.mimeType);
      return res.send(image.bytes);
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
      });
    }
  });

  return router;
}

module.exports = { createFilesRouter };
