'use strict';

// 记忆库的向量 key 三个口子。key 只进私有文件，回包里没有它的任何一截；
// 存之前先真调一次向量和重排，调不通就不存（旧的那份也不动）。

const express = require('express');
const { indexFor } = require('../lib/memory-vector-index');
const { keyFileFor, scrubSecrets } = require('../lib/memory-vector-key');

const FIELDS = ['apiKey', 'baseUrl', 'embedModel', 'rerankModel'];
const UPSTREAM_CODES = ['unauthorized', 'unreachable', 'timeout', 'bad_response'];

// 要洗的只有 key 本身（她可能把它填进了别的栏，所以正文里除了 apiKey，其它栏里
// 出现的同一串也算），⛔ 把地址、模型名也抹掉——回包该是 GET 那份字段和有效值。
function secretsOf(body) {
  if (!body || typeof body !== 'object') return [];
  const key = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (!key) return [];
  return [key, ...Object.values(body).filter((value) => typeof value === 'string' && value.includes(key))];
}

// 报错文本里连字段名一起洗：字段名是从正文来的，她可能把 key 当字段名递上来。
function redact(text, secrets, body) {
  const value = text === undefined || text === null ? '' : String(text);
  const names = body && typeof body === 'object' ? Object.keys(body) : [];
  return scrubSecrets(value, [...secrets, ...names]);
}

function problem(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '正文要是一个对象。';
  for (const key of Object.keys(body)) {
    if (!FIELDS.includes(key)) return `正文里不许有「${key}」。`;
  }
  if (typeof body.apiKey !== 'string' || !body.apiKey.trim()) return '「apiKey」不能空。';
  if (body.apiKey.length > 4000) return '「apiKey」太长。';
  for (const key of ['baseUrl', 'embedModel', 'rerankModel']) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'string' || !body[key].trim()) return `「${key}」要是非空文本。`;
  }
  return null;
}

function createMemoryVectorRouter({ store, config, requireToken, privateFiles, client }) {
  const router = express.Router();
  router.use(requireToken);
  const index = indexFor(store, keyFileFor(config.tokenFile), { privateFiles, client });

  router.get('/api/memory/vector-settings', (req, res) => {
    try {
      return res.json(index.settings());
    } catch {
      return res.status(500).json({ code: 'settings_unavailable', error: '向量设置暂时读不了。' });
    }
  });

  router.put('/api/memory/vector-settings', async (req, res) => {
    const secrets = secretsOf(req.body);
    const bad = problem(req.body);
    if (bad) return res.status(400).json({ code: 'invalid_request', error: redact(bad, secrets, req.body) });
    try {
      return res.json(scrubSecrets(await index.save(req.body), secrets));
    } catch (failure) {
      const code = failure?.code;
      if (code === 'invalid_request') return res.status(400).json({ code, error: redact(failure.message, secrets, req.body) });
      // 存文件失败：只给一句人话，⛔ 路径、系统原文。
      if (code === 'key_file_write_failed') return res.status(500).json({ code, error: redact(failure.message, secrets, req.body) });
      if (UPSTREAM_CODES.includes(code)) {
        const body = { code };
        if (failure.upstreamStatus !== undefined) body.upstreamStatus = failure.upstreamStatus;
        return res.status(422).json({ ...body, error: '这把 key 没调通，没有保存。' });
      }
      const message = redact(failure?.message, secrets, req.body);
      return res.status(500).json({ code: 'save_failed', error: message || '这把 key 没有存下来。' });
    }
  });

  router.delete('/api/memory/vector-settings', (req, res) => {
    try {
      return res.json(index.remove());
    } catch {
      return res.status(500).json({ code: 'remove_failed', error: 'key 文件没有删掉。' });
    }
  });

  return router;
}

module.exports = createMemoryVectorRouter;