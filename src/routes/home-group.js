const express = require('express');
const HomeConnection = require('../lib/HomeConnection');
const HomeGroupSettings = require('../lib/HomeGroupSettings');
const DmAttachments = require('../lib/dm-attachments');
const groupAttachments = require('../lib/home-group-attachments');
const { homeKeyRejected } = require('../lib/home-data-shape');

function createHomeGroupRouter({ group, settings = null, requireToken, device }) {
  const router = express.Router();
  router.use('/api/home-group', requireToken);
  router.get('/api/home-group/settings', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ groups: settings ? settings.snapshot() : {
      home: { ...HomeGroupSettings.DEFAULTS.home }, app: { ...HomeGroupSettings.DEFAULTS.app },
    } });
  });
  router.put('/api/home-group/settings', (req, res) => {
    if (!settings) return res.status(503).json({ error: 'home group settings are unavailable' });
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !['group', 'senders', 'fallbackMinutes'].includes(key))
        || !['home', 'app'].includes(body.group)) {
      return res.status(400).json({ error: 'group, senders, and fallbackMinutes are required' });
    }
    try {
      const groups = settings.update(body.group, {
        senders: body.senders,
        fallbackMinutes: body.fallbackMinutes,
      });
      return res.json({ groups });
    } catch (error) {
      const status = error.code === 'home_group_settings_write_failed' ? 500 : 400;
      return res.status(status).json({ error: status === 500 ? 'home group settings could not be saved' : error.message });
    }
  });
  router.get('/api/home-group', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ...(group ? group.snapshot() : { enabled: false, connected: false, name: null, members: [], messages: [] }), device: device() });
  });
  router.use('/api/home-group', (_req, res, next) => {
    if (!group) return res.status(409).json({ enabled: false, error: 'home group is not enabled' });
    next();
  });
  router.get('/api/home-group/history', async (req, res) => {
    const before = req.query.before;
    if (before === undefined) {
      return res.status(400).json({ error: 'before is required; the newest page comes from the home-group snapshot' });
    }
    try {
      const page = await group.pageOlder(String(before), req.query.limit);
      res.json(page);
    } catch (error) {
      const status = error.code === 'disconnected' ? 503
        : error.code === 'home_paging_unsupported' ? 501
        : error.code === 'invalid_before' ? 400
        : error.statusCode === 400 && error.upstreamError === 'invalid_before' ? 400
        : 502;
      res.status(status).json({ error: status === 503 ? 'disconnected'
        : status === 501 ? 'home_paging_unsupported'
        : status === 400 ? 'invalid_before' : 'home request failed' });
    }
  });
  router.get('/api/home-group/events', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = event => {
      try {
        if (res.writableLength > 4 * 1024 * 1024) return res.destroy();
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch { res.destroy(); }
    };
    const message = row => send({ type: 'message', message: row });
    const snapshot = state => send({ type: 'snapshot', ...state });
    const connection = state => send({ type: 'connection', ...state });
    const roster = membership => send({ type: 'roster', ...membership });
    const close = () => res.end();
    group.on('message', message);
    group.on('snapshot', snapshot);
    group.on('connection', connection);
    group.on('roster', roster);
    group.on('close', close);
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
    heartbeat.unref?.();
    res.on('close', () => {
      clearInterval(heartbeat);
      group.off('message', message);
      group.off('snapshot', snapshot);
      group.off('connection', connection);
      group.off('roster', roster);
      group.off('close', close);
    });
    send({ type: 'snapshot', ...group.snapshot() });
  });
  router.post('/api/home-group/chat', async (req, res) => {
    const body = req.body;
    const native = group.kind === 'mousecrew';
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !['message', 'clientMessageId', ...(native ? ['attachments'] : [])].includes(key))
        || typeof body.message !== 'string' || (!body.message.trim() && !(native && Array.isArray(body.attachments) && body.attachments.length)) || body.message.length > 100000
        || typeof body.clientMessageId !== 'string' || !/^[\w-]{1,128}$/.test(body.clientMessageId)) {
      return res.status(400).json({ error: 'message (1–100000 characters) and clientMessageId (1–128 letters, digits, _ or -) required; text only' });
    }
    try {
      if (native) DmAttachments.prepareAttachments(body.attachments);
      res.json(await group.send(body.message, body.clientMessageId, body.attachments));
    }
    catch (error) {
      const rejected = homeKeyRejected(error);
      if (rejected) return res.status(rejected.status).json(rejected.body);
      if (error.statusCode) return res.status(error.statusCode).json(error.upstreamError === undefined
        ? (native && error.statusCode === 400 ? { error: error.message } : {}) : { error: error.upstreamError });
      const status = error.code === 'disconnected' ? 503 : error.code === 'duplicate_client_message_id' ? 409
        : error.code === 'too_many_pending' ? 429 : 502;
      res.status(status).json({ error: status === 503 ? 'home is disconnected'
        : status === 409 ? 'clientMessageId is already pending' : status === 429 ? 'too many pending messages' : 'home request failed; delivery is unconfirmed' });
    }
  });
  router.get('/api/home-group/attachment', async (req, res) => {
    let endpoint = req.query.path;
    if (group.kind === 'mousecrew') {
      try { endpoint = groupAttachments.readHandle(endpoint); }
      catch { return res.status(400).json({ error: 'invalid home attachment path' }); }
    } else if (!HomeConnection.isUploadPath(endpoint)) return res.status(400).json({ error: 'invalid home attachment path' });
    try {
      const bytes = await group.download(endpoint);
      if (group.kind === 'mousecrew' && !bytes.length) throw new Error('empty_attachment');
      res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment',
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store' });
      res.send(bytes);
    } catch (error) {
      res.status(error.code === 'disconnected' ? 503 : 502).json({ error: group.kind === 'mousecrew' ? '附件现在读不到，请稍后再试。' : 'home attachment unavailable' });
    }
  });
  return router;
}

module.exports = { createHomeGroupRouter };
