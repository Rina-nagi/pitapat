const express = require('express');
const DmAttachments = require('../lib/dm-attachments');

function createAttachmentsRouter({ requireToken }) {
  const router = express.Router();
  router.use('/api/attachments', requireToken);

  router.get('/api/attachments/limits', (_req, res) => {
    const { LIMITS, IMAGE_TYPES } = DmAttachments;
    res.json({
      count: LIMITS.count,
      fileBytes: LIMITS.fileBytes,
      totalBytes: LIMITS.totalBytes,
      requestBytes: DmAttachments.REQUEST_BYTES,
      imageTypes: [...IMAGE_TYPES],
    });
  });

  return router;
}

module.exports = { createAttachmentsRouter };
