const express = require('express');

const FAILURES = {
  codex_not_installed: [503, 'Codex is not installed'],
  codex_rejected: [502, 'Codex reset request rejected'],
  codex_timeout: [504, 'Codex reset request timed out'],
  codex_response_invalid: [502, 'Codex reset response is invalid'],
};

function createQuotaRouter({ requireToken, quotaStore, codexQuota, manager, logbook }) {
  const router = express.Router();
  let resetting = false;
  router.post('/api/quota/codex/reset-credit', requireToken, async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || typeof body.creditId !== 'string' || body.creditId.length < 1 || body.creditId.length > 200
        || typeof body.idempotencyKey !== 'string' || !/^[A-Za-z0-9-]{8,100}$/.test(body.idempotencyKey)) {
      return res.status(400).json({ error: 'Invalid reset request', code: 'invalid_request' });
    }
    if (resetting) return res.status(409).json({ error: 'Reset already in progress', code: 'reset_in_progress' });
    resetting = true;
    try {
      const result = await codexQuota.consumeResetCredit({ idempotencyKey: body.idempotencyKey, creditId: body.creditId });
      let quota = null;
      if (result.quota) {
        const recorded = quotaStore.record(result.quota);
        if (recorded) {
          quota = { ...recorded, billing: 'subscription', now: new Date(quotaStore.now()).toISOString() };
          for (const [agent, status] of Object.entries(manager.status())) {
            if (status.transport === 'local' && status.quota?.provider === 'codex' && status.quota.billing === 'subscription') {
              manager.emit('quota', { agent, ...quota });
            }
          }
        }
      }
      return res.json({ outcome: result.outcome, quota });
    } catch (error) {
      const code = Object.hasOwn(FAILURES, error.code) ? error.code : 'codex_response_invalid';
      const [status, message] = FAILURES[code];
      logbook?.append({ level: 'warn', kind: 'quota', text: code });
      return res.status(status).json({ error: message, code });
    } finally { resetting = false; }
  });
  return router;
}

module.exports = { createQuotaRouter };
