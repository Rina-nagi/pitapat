'use strict';

const express = require('express');
const VoiceService = require('../lib/voice-service');

const KNOWN = new Set(['invalid_request', 'no_key', 'voice_provider_unknown', 'voice_region_unknown', 'voice_provider_cannot', 'voice_model_unknown',
  'voice_settings_unsafe', 'voice_settings_write_failed', 'model_disk_error', 'model_remote_unavailable',
  'key_unauthorized', 'key_upstream', 'key_timeout', 'key_unreachable']);

const isId = value => typeof value === 'string' && value.length > 0 && value.length <= 200;

function problem(body, fields, required = []) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '正文要是一个对象。';
  const keys = Object.keys(body);
  if (!keys.length || keys.some(key => !fields.includes(key)) || required.some(key => body[key] === undefined)) return '语音设置字段不对。';
  for (const field of ['stt', 'tts', 'region', 'sttModel', 'ttsModel']) {
    if (body[field] !== undefined && !isId(body[field])) return '服务商、地区和模型要写它的 id。';
  }
  if (body.apiKey !== undefined && (typeof body.apiKey !== 'string' || !body.apiKey.trim()
    || body.apiKey.length > 4000 || /[\r\n]/.test(body.apiKey))) return 'key 要是非空的单行文本。';
  return null;
}

function createVoiceRouter({ config, requireToken, privateFiles, voice = null, rosterStore, manager, logbook }) {
  const router = express.Router();
  const service = voice || new VoiceService({ tokenFile: config.tokenFile, privateFiles, rosterStore, manager, logbook });
  router.voice = service;
  const reply = (req, res, value, status = 200) => res.status(status).json(service.clean(value, [req.body?.apiKey]));
  const failure = (req, res, error) => {
    const known = KNOWN.has(error.code);
    return reply(req, res, {
      code: known ? error.code : 'voice_failed',
      error: known ? error.message : '语音设置暂时处理不了。',
      ...(error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {}),
    }, known ? error.status || 500 : 500);
  };
  const answer = async (req, res, bad, action) => {
    if (bad) return reply(req, res, { code: 'invalid_request', error: bad }, 400);
    try { return reply(req, res, await action()); }
    catch (error) { return failure(req, res, error); }
  };
  router.get('/api/voice/settings', requireToken, (req, res) => reply(req, res, service.snapshot()));
  router.put('/api/voice/settings', requireToken, (req, res) => answer(req, res,
    problem(req.body, ['stt', 'tts']), () => service.choose(req.body)));
  router.put('/api/voice/providers/:id/key', requireToken, (req, res) => answer(req, res,
    problem(req.body, ['apiKey', 'region'], ['apiKey']), () => service.storeKey(req.params.id, req.body)));
  router.put('/api/voice/providers/:id', requireToken, (req, res) => answer(req, res,
    problem(req.body, ['region', 'sttModel', 'ttsModel']), () => service.updateProvider(req.params.id, req.body)));
  router.delete('/api/voice/providers/:id/key', requireToken, (req, res) => {
    const { region } = req.query;
    return answer(req, res, region !== undefined && !isId(region) ? '服务商和地区要写它的 id。' : null,
      () => service.removeKey(req.params.id, { region }));
  });
  router.get('/api/voice/models', requireToken, (req, res) => reply(req, res, service.models.status()));
  router.post('/api/voice/models/download', requireToken, (req, res) => reply(req, res, service.models.start()));
  return router;
}

module.exports = createVoiceRouter;
