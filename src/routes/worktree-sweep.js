const express = require('express');
const { mainAgentGate } = require('../lib/order-brain');

function createWorktreeSweepRouter({ sweep, triggers, mainAgent, manager }) {
  const router = express.Router();
  router.get('/api/worktree-sweep', async (req, res) => {
    try { return res.json(await sweep.previewPage(req.query)); }
    catch (error) {
      if (error.statusCode === 400) return res.status(400).json(error.body);
      return res.status(503).json({ error: '读不到工作树、单或在用的目录，这次不判定' });
    }
  });
  router.post('/api/main-agent/worktree-sweep', async (req, res) => {
    if (!mainAgentGate(req, res, { mainAgent, manager })) return;
    try { return res.json(await triggers.manual()); }
    catch (error) { return res.status(error.statusCode || 503).json({ error: error.code === 'sweep_running'
      ? error.message : '工作树清理没能完成', ...(error.code ? { code: error.code } : {}) }); }
  });
  return router;
}

module.exports = { createWorktreeSweepRouter };
