// routes/usage.js — the read-only "how much did we use" window. Answers are summed
// on demand from the usage ledger; the route never sees anything but numbers and
// names (no message text, no tool payloads — the ledger never holds them).

const express = require('express');
const { USAGE_GROUPINGS, USAGE_BILLINGS } = require('../lib/usage-ledger');

function badRequest(res, message) {
  return res.status(400).json({ error: message });
}

function parseBoundary(value, label) {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function createUsageRouter({ usageLedger, requireToken, providerBalance }) {
  const router = express.Router();
  router.use('/api/usage', requireToken);

  // Remaining balance at each configured provider, asked live by pi-usage —
  // separate from the ledger, which only knows how much we spent.
  router.get('/api/usage/balances', async (req, res) => {
    try {
      const fresh = req.query.fresh === '1';
      const answer = providerBalance && typeof providerBalance.balances === 'function'
        ? await providerBalance.balances(fresh ? { fresh: true } : undefined)
        : { providers: [] };
      res.json({ providers: Array.isArray(answer?.providers) ? answer.providers : [] });
    } catch {
      res.json({ providers: [] });
    }
  });

  router.get('/api/usage', (req, res) => {
    const { from, to, by, billing } = req.query;
    if (by !== undefined && !USAGE_GROUPINGS.includes(by)) {
      return badRequest(res, `by 只认 ${USAGE_GROUPINGS.join(' / ')}`);
    }
    if (billing !== undefined && !USAGE_BILLINGS.includes(billing)) {
      return badRequest(res, `billing 只认 ${USAGE_BILLINGS.join(' / ')}`);
    }
    const fromMs = parseBoundary(from);
    const toMs = parseBoundary(to);
    if (fromMs === null || toMs === null) {
      return badRequest(res, 'from / to 要是能解析的时间（ISO 字符串）');
    }
    if (fromMs !== undefined && toMs !== undefined && fromMs >= toMs) {
      return badRequest(res, 'from 要早于 to');
    }
    res.json(usageLedger.summarize({
      ...(fromMs !== undefined ? { from: fromMs } : {}),
      ...(toMs !== undefined ? { to: toMs } : {}),
      ...(by !== undefined ? { by } : {}),
      ...(billing !== undefined ? { billing } : {}),
    }));
  });

  // Individual calls, newest first. The cursor continues an older page and is
  // a row id, never a timestamp — calls sharing one millisecond stay exactly
  // once each across pages.
  router.get('/api/usage/rows', (req, res) => {
    const { from, to, agent, billing, cursor } = req.query;
    let { limit } = req.query;
    if (billing !== undefined && !USAGE_BILLINGS.includes(billing)) {
      return badRequest(res, `billing 只认 ${USAGE_BILLINGS.join(' / ')}`);
    }
    const fromMs = parseBoundary(from);
    const toMs = parseBoundary(to);
    if (fromMs === null || toMs === null) {
      return badRequest(res, 'from / to 要是能解析的时间（ISO 字符串）');
    }
    if (fromMs !== undefined && toMs !== undefined && fromMs >= toMs) {
      return badRequest(res, 'from 要早于 to');
    }
    if (agent !== undefined && (typeof agent !== 'string' || !agent)) {
      return badRequest(res, 'agent 要是小机的名字');
    }
    let cursorId;
    if (cursor !== undefined) {
      cursorId = Number(cursor);
      if (!Number.isInteger(cursorId) || cursorId <= 0) return badRequest(res, 'cursor 要是一个正整数（上一页给的 nextCursor）');
    }
    if (limit === undefined) {
      limit = 50;
    } else {
      limit = Number(limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        return badRequest(res, 'limit 要是 1~200 的整数（默认 50）');
      }
    }
    res.json(usageLedger.listRows({
      ...(fromMs !== undefined ? { from: fromMs } : {}),
      ...(toMs !== undefined ? { to: toMs } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(billing !== undefined ? { billing } : {}),
      ...(cursorId !== undefined ? { cursor: cursorId } : {}),
      limit,
    }));
  });

  return router;
}

module.exports = { createUsageRouter };
