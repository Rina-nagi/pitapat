// routes/logs.js — read-only window onto the logbook. The interface polls this with
// `after` every second or two; everything here is answered from the logbook's index,
// never by re-reading the whole file.

const express = require('express');

const LEVELS = new Set(['warn', 'error']);

function badRequest(res, message) {
  return res.status(400).json({ error: message });
}

function createLogsRouter({ logbook, requireToken }) {
  const router = express.Router();
  router.use('/api/logs', requireToken);

  router.get('/api/logs', (req, res) => {
    const { limit, after, before, agent, server, level, q } = req.query;

    let parsedLimit = 200;
    if (limit !== undefined) {
      parsedLimit = Number(limit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
        return badRequest(res, 'limit 要是一个正整数');
      }
      if (parsedLimit > 500) parsedLimit = 500;
    }

    const parseSeq = (value) => {
      if (value === undefined) return undefined;
      const parsed = Number(value);
      return Number.isInteger(parsed) && parsed >= 0 && String(parsed) === String(value).trim() ? parsed : null;
    };
    const parsedAfter = parseSeq(after);
    const parsedBefore = parseSeq(before);
    if (parsedAfter === null || parsedBefore === null) {
      return badRequest(res, 'after / before 要是整数序号');
    }
    if (parsedAfter !== undefined && parsedBefore !== undefined) {
      return badRequest(res, 'after 和 before 只能给一个');
    }

    if (server !== undefined && server !== '1') {
      return badRequest(res, 'server 只认 1');
    }
    if (server === '1' && agent !== undefined) {
      return badRequest(res, 'server=1 和 agent 不能一起用');
    }
    if (level !== undefined && !LEVELS.has(level)) {
      return badRequest(res, 'level 只认 warn 或 error');
    }

    const result = logbook.query({
      limit: parsedLimit,
      ...(parsedAfter !== undefined ? { after: parsedAfter } : {}),
      ...(parsedBefore !== undefined ? { before: parsedBefore } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(server === '1' ? { server: true } : {}),
      ...(level !== undefined ? { level } : {}),
      ...(typeof q === 'string' && q ? { q } : {}),
    });
    return res.json(result);
  });

  return router;
}

module.exports = { createLogsRouter };
