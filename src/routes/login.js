const express = require('express');

function providerFailure(res, error) {
  if (error?.code === 'provider_in_use') {
    return res.status(409).json({ error: 'provider is in use', code: error.code, windows: error.windows });
  }
  if (error?.code === 'invalid_models_file') {
    return res.status(409).json({ error: 'models.json is invalid', code: error.code });
  }
  if (error?.code === 'magpie_provider_auto') {
    return res.status(409).json({ error: '这台服务商跟着本机 magpie 自动同步，不能在这里改', code: error.code });
  }
  if (['unknown_provider', 'unknown_custom_provider'].includes(error?.code)) {
    return res.status(404).json({ error: 'provider not found', code: error.code });
  }
  if (error?.code === 'pi_not_found') {
    return res.status(409).json({ error: 'Pi is not installed.', code: error.code });
  }
  if (error instanceof TypeError || error?.code === 'invalid_custom_provider') {
    return res.status(400).json({ error: 'invalid provider settings', code: 'invalid_custom_provider' });
  }
  return res.status(500).json({ error: 'provider settings are unavailable' });
}

function probeFailure(res, error) {
  if (error?.code === 'pi_not_found') return providerFailure(res, error);
  if (error instanceof TypeError) {
    return res.status(400).json({ error: 'invalid model probe settings', code: 'invalid_model_probe' });
  }
  const kinds = new Set(['invalid_key', 'unreachable', 'timeout', 'model_list_unavailable', 'invalid_model_list']);
  if (!kinds.has(error?.code)) return res.status(500).json({ error: 'model probe is unavailable' });
  return res.status(error.code === 'timeout' ? 504 : 502).json({
    error: 'model probe failed', code: error.code,
    ...(Number.isInteger(error.upstreamStatus) ? { upstreamStatus: error.upstreamStatus } : {}),
  });
}

function createLoginRouter({ login, requireToken }) {
  if (!login) throw new TypeError('login service is required');
  const router = express.Router();
  router.use('/api/login', requireToken);

  router.get('/api/login/providers', async (_req, res) => {
    try {
      return res.json(await login.listProviders());
    } catch (error) {
      if (error?.code === 'login_cancelled') {
        return res.status(503).json({ error: 'the server is stopping', code: 'server_stopping' });
      }
      return res.status(500).json({ error: 'login providers are unavailable' });
    }
  });

  router.get('/api/login/models', async (req, res) => {
    try {
      return res.json({ models: await login.listModels(req.query.provider) });
    } catch (error) {
      if (error?.code === 'pi_not_found') {
        return res.status(409).json({ error: 'Pi is not installed.', code: error.code });
      }
      if (error?.code === 'acp_not_installed') return res.status(409).json({ error: `尚未安装 ${error.command}。`, code: error.code, installUrl: error.installUrl, ...(error.provider ? { provider: error.provider } : {}) });
      if (error?.code === 'acp_models_unavailable') return res.status(502).json({ error: `${error.name} 型号暂时读不到，请重新读取。`, code: error.code, ...(error.provider ? { provider: error.provider } : {}) });
      return res.status(400).json({ error: 'unknown login provider' });
    }
  });

  router.post('/api/login/providers', async (req, res) => {
    try { return res.status(201).json({ provider: await login.addProvider(req.body) }); }
    catch (error) { return providerFailure(res, error); }
  });

  router.put('/api/login/providers/:providerId', async (req, res) => {
    try { return res.json({ provider: await login.updateProvider(req.params.providerId, req.body) }); }
    catch (error) { return providerFailure(res, error); }
  });

  router.delete('/api/login/providers/:providerId', async (req, res) => {
    try { return res.json(await login.deleteProvider(req.params.providerId)); }
    catch (error) { return providerFailure(res, error); }
  });

  router.post('/api/login/models/probe', async (req, res) => {
    try { return res.json({ models: await login.probeModels(req.body) }); }
    catch (error) { return probeFailure(res, error); }
  });

  router.post('/api/login', async (req, res) => {
    try {
      return res.status(202).json({ loginId: await login.startLogin(req.body) });
    } catch (error) {
      if (error?.code === 'login_in_progress') {
        return res.status(409).json({
          error: error.message, code: error.code, loginId: error.loginId,
        });
      }
      if (error?.code === 'invalid_wake_items') {
        return res.status(400).json({ error: error.errors[0], details: error.errors, code: 'invalid_wake_items' });
      }
      return res.status(400).json({ error: 'Invalid login request.', code: 'invalid_login_request' });
    }
  });

  router.post('/api/login/relogin', async (req, res) => {
    try {
      return res.status(202).json({ loginId: await login.startRelogin(req.body) });
    } catch (error) {
      if (error?.code === 'login_in_progress') {
        return res.status(409).json({
          error: error.message, code: error.code, loginId: error.loginId,
        });
      }
      return res.status(400).json({ error: 'Invalid relogin request.', code: 'invalid_relogin_request' });
    }
  });

  router.get('/api/login/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = event => {
      try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch { /* closing */ }
    };
    send({ type: 'login_state', ...login.state() });
    const remove = login.onEvent(send);
    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch { /* closing */ }
    }, 15_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      remove();
    });
  });

  router.get('/api/login/state', (_req, res) => res.json(login.state()));

  router.post('/api/login/prompts/:promptId', (req, res) => {
    try {
      if (!req.body || typeof req.body.value !== 'string') {
        return res.status(400).json({ error: 'prompt value must be a string' });
      }
      if (!login.respondPrompt(req.params.promptId, req.body.value)) {
        return res.status(404).json({ error: 'login prompt not found' });
      }
      return res.json({ ok: true });
    } catch {
      return res.status(404).json({ error: 'login prompt not found' });
    }
  });

  router.delete('/api/login/prompts/:promptId', (req, res) => {
    try {
      if (!login.cancelPrompt(req.params.promptId)) {
        return res.status(404).json({ error: 'login prompt not found' });
      }
      return res.json({ ok: true });
    } catch {
      return res.status(404).json({ error: 'login prompt not found' });
    }
  });

  router.delete('/api/login/:loginId', (req, res) => {
    try {
      if (!login.cancelLogin(req.params.loginId)) {
        return res.status(404).json({ error: 'active login not found' });
      }
      return res.json({ ok: true });
    } catch {
      return res.status(404).json({ error: 'active login not found' });
    }
  });

  return router;
}

module.exports = { createLoginRouter };
