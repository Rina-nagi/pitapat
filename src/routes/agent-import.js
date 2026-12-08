const express = require('express');
const { capabilitiesFor, isRunner } = require('../lib/runner-capabilities');
const summarizePi = require('../lib/runners/pi-summarize');

const ALIVE_MS = 15_000;

function createAgentImportRouter({ manager, timing = {} }) {
  const router = express.Router();
  const aliveMs = timing.aliveMs ?? ALIVE_MS;
  const timeoutMs = timing.timeoutMs;

  router.post('/api/agents/:id/import/summarize', async (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local') return res.status(404).json({ error: 'not a local agent' });
    if (cfg.runner !== 'pi') {
      return res.status(409).json({ error: 'summarize needs a pi window', code: 'not_pi_window' });
    }
    const prompt = req.body?.prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'prompt must be a non-empty string' });
    }

    const controller = new AbortController();
    let closed = false;
    const write = (event) => {
      if (closed) return;
      res.write(`${JSON.stringify(event)}\n`);
    };
    res.on('close', () => {
      closed = true;
      controller.abort();
    });
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    write({ type: 'alive' });
    const keepAlive = setInterval(() => write({ type: 'alive' }), aliveMs);
    keepAlive.unref?.();
    try {
      const summary = await summarizePi(cfg.pi, prompt, { signal: controller.signal, timeoutMs });
      write({ type: 'done', summary });
    } catch (error) {
      write({ type: 'failed', category: typeof error.category === 'string' ? error.category : 'process_error' });
    } finally {
      clearInterval(keepAlive);
      if (!closed) res.end();
    }
  });

  router.post('/api/agents/:id/session/adopt', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local') return res.status(404).json({ error: 'not a local agent' });
    const rt = manager.runtime(req.params.id);

    const body = req.body || {};
    if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      return res.status(400).json({ error: 'sessionId must be a non-empty string' });
    }
    if (body.title !== undefined && body.title !== null && typeof body.title !== 'string') {
      return res.status(400).json({ error: 'title must be a string or null' });
    }
    if (!isRunner(body.runner) || !capabilitiesFor(body.runner).canImport) {
      return res.status(400).json({ error: 'runner must be "pi" or "claude"' });
    }
    if (body.runner !== cfg.runner) {
      return res.status(409).json({
        error: 'session belongs to a different runner', code: 'session_runner_mismatch',
      });
    }

    const result = rt.adoptImportedSession(
      body.sessionId,
      body.title,
      body.runner,
    );
    if (result.reason === 'runner_mismatch') {
      return res.status(409).json({
        error: 'session belongs to a different runner', code: 'session_runner_mismatch',
      });
    }
    if (result.reason === 'not_found') return res.status(404).json({ error: 'session not found' });
    if (result.reason === 'busy') return res.status(409).json({ error: 'agent is busy' });
    res.json({ ok: true });
  });

  return router;
}

module.exports = { createAgentImportRouter };