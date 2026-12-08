const readBackgroundOutput = require('../lib/background-output');

module.exports = function backgroundTasks({ router, manager, agentBroadcast, insertDirectMessage }) {
  manager.on('background-task', ({ agent, turnId, ...event }) => {
    if (event.action === 'started' || event.action === 'finished') {
      const metadata = { type: 'background-task', ...event, ...(turnId ? { executionTurnId: turnId } : {}) };
      const content = event.action === 'started' ? '放出去' : '交回来了';
      insertDirectMessage(agent, 'system', content, event.ts, metadata);
    }
    agentBroadcast(agent, { type: 'background-task', ...event, ...(turnId ? { turnId } : {}) });
  });

  router.get('/api/agent/:id/background-tasks', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: '取不到' });
    if (cfg.transport !== 'local') return res.status(409).json({ error: '取不到' });
    return res.json(manager.runtime(req.params.id).readBackgroundTasks());
  });

  router.get('/api/agent/:id/background-tasks/:taskId/output', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg || cfg.transport !== 'local') return res.status(404).json({ error: '取不到' });
    try { return res.json(readBackgroundOutput(manager.runtime(req.params.id), req.params.taskId)); }
    catch { return res.status(404).json({ error: '取不到' }); }
  });
};
