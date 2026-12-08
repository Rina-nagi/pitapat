'use strict';

const express = require('express');
const conversationScope = require('../../kit/core/conversationArchive/conversationScope');
const archiveLocality = require('../lib/archive-locality');
const dmLivesAtHome = require('../lib/dm-lives-at-home');
const homeMemory = require('../lib/home-memory');
const memoryErrorResponse = require('../lib/memory-error-response');
const parseMemoryList = require('../../kit/core/memory/parseMemoryList');
const parseMemoryEntries = require('../../kit/core/memory/parseMemoryEntries');
const parseWorldbook = require('../../kit/core/memory/parseWorldbook');
const readImportPrompt = require('../../kit/core/memory/readImportPrompt');

const BODY_FIELDS = ['content', 'title', 'focus', 'happenedAt', 'type', 'quote',
  'triggers', 'aliases', 'antiTriggers',
  'topics', 'valence', 'arousal', 'tension', 'confidence', 'links'];
const KEY_FIELDS = ['triggers', 'aliases', 'antiTriggers'];
// 加成字段的形状和范围归 kit/core/memory/bonusFields（库那边也走它），这里只放行、不判类型。
const BONUS_FIELDS = ['topics', 'valence', 'arousal', 'tension', 'confidence', 'links'];
const IMPORT_FIELDS = ['format', 'text', 'dryRun'];
const IMPORT_FORMATS = ['list', 'worldbook'];
const IMPORT_LIMIT = 2000;

function parseListImport(text) {
  if (!['{', '['].includes(text.trimStart()[0])) return parseMemoryList(text);
  try {
    return parseMemoryEntries(text);
  } catch (error) {
    if (error.code !== 'unknown_format') throw error;
    const list = parseMemoryList(text);
    if (list.items.length) return list;
    throw error;
  }
}

function createMemoryRouter({ memory, manager, workspace, homeBridge, requireToken, memoryRecall }) {
  const router = express.Router();
  const failure = (res, status, code, message) => res.status(status).json({ code, error: message });

  const context = (req, res) => {
    const target = workspace.workspaces().find(item => item.id === req.params.id);
    if (!target) {
      failure(res, 404, 'unknown_workspace', '这个工作区已不在列表里。');
      return null;
    }
    const windows = manager.list().filter(window => window.workspace === target.id);
    const code = archiveLocality(homeBridge?.config?.kind, windows);
    if (code === 'not_local') {
      failure(res, 409, code, '远端窗口的原话不在本机库，这台看不到这个工作区的记忆库。');
      return null;
    }
    const home = windows.filter(window => dmLivesAtHome(homeBridge?.config?.kind, window));
    return { scope: conversationScope({ workspace: target.id }), home: home.find(window => !window.side) || home[0] };
  };

  const entryId = (req) => {
    const id = Number(req.params.entry);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  };

  // 导入的正文只许 format / text / dryRun；format 只有两种，text 是原文，dryRun 可省。
  const importProblem = (body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return '正文要是一个对象。';
    for (const key of Object.keys(body)) {
      if (!IMPORT_FIELDS.includes(key)) return `正文里不许有「${key}」。`;
    }
    if (!IMPORT_FORMATS.includes(body.format)) return '「format」只能是 list 或 worldbook。';
    if (typeof body.text !== 'string') return '「text」要是文本。';
    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') return '「dryRun」要是 true 或 false。';
    return null;
  };

  // 正文只许那几个键、类型不对就 400；三栏是字符串数组，content 要是文本，别的可选字段可以 null。
  const bodyProblem = (body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return '正文要是一个对象。';
    for (const key of Object.keys(body)) {
      if (!BODY_FIELDS.includes(key)) return `正文里不许有「${key}」。`;
      if (BONUS_FIELDS.includes(key)) continue;
      if (KEY_FIELDS.includes(key)) {
        if (!Array.isArray(body[key]) || body[key].some((item) => typeof item !== 'string')) {
          return `「${key}」要是字符串数组。`;
        }
      } else if (key === 'content') {
        if (typeof body[key] !== 'string') return '「content」要是文本。';
      } else if (body[key] !== null && typeof body[key] !== 'string') {
        return `「${key}」要是文本。`;
      }
    }
    return null;
  };

  const answer = (res, error, next) => {
    const code = error && error.code;
    if (code === 'home_unreachable') return failure(res, 503, code, error.message);
    if (code === 'home_rejected') return failure(res, 403, code, error.message);
    const problem = memoryErrorResponse(error);
    if (problem) return res.status(problem.status).json(problem.body);
    return next(error);
  };

  router.get('/api/workspaces/:id/memory', requireToken, async (req, res, next) => {
    const target = context(req, res);
    if (!target) return;
    try {
      if (target.home) {
        const query = memory.listQuery(req.query);
        const body = query.ids ? { ids: query.ids.join(',') } : {
          q: req.query.q ?? '', limit: String(query.limit),
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(req.query.cursor === undefined ? {} : { cursor: req.query.cursor }),
        };
        return res.json(await homeMemory.listPage(homeBridge, target.home, body));
      }
      return res.json(memory.listPage(target.scope, req.query));
    } catch (error) {
      return answer(res, error, next);
    }
  });

  router.get('/api/workspaces/:id/memory/recall-log', requireToken, async (req, res, next) => {
    const target = context(req, res);
    if (!target) return;
    const requested = typeof req.query.limit === 'string' && /^\d+$/.test(req.query.limit) ? Number(req.query.limit) : 0;
    const limit = Math.min(requested || 50, 200);
    try {
      return res.json(target.home ? await homeMemory.recallLog(homeBridge, target.home, limit)
        : { rounds: memoryRecall.list(target.scope, limit) });
    } catch (error) {
      if (target.home) return answer(res, error, next);
      return failure(res, 500, 'recall_log_unavailable', '暂时读不到召回记录，请稍后再试。');
    }
  });

  router.patch('/api/workspaces/:id/memory/:entry(\\d+)', requireToken, async (req, res, next) => {
    const target = context(req, res);
    if (!target) return;
    const id = entryId(req);
    if (id === null) return failure(res, 404, 'unknown_memory', '这条记忆不在了。');
    const problem = bodyProblem(req.body);
    if (problem) return failure(res, 400, 'invalid_request', problem);
    try {
      const result = target.home ? await homeMemory.update(homeBridge, target.home, id, req.body)
        : memory.update(target.scope, id, req.body);
      if (!result) return failure(res, 404, 'unknown_memory', '这条记忆不在了。');
      return res.json(result);
    } catch (error) {
      return answer(res, error, next);
    }
  });

  router.delete('/api/workspaces/:id/memory/:entry(\\d+)', requireToken, async (req, res, next) => {
    const target = context(req, res);
    if (!target) return;
    const id = entryId(req);
    if (id === null) return failure(res, 404, 'unknown_memory', '这条记忆不在了。');
    try {
      if (target.home) return res.json(await homeMemory.remove(homeBridge, target.home, id));
      if (!memory.remove(target.scope, id)) return failure(res, 404, 'unknown_memory', '这条记忆不在了。');
      return res.json({ deleted: id });
    } catch (error) {
      return answer(res, error, next);
    }
  });

  router.post('/api/workspaces/:id/memory/:entry(\\d+)/approve', requireToken, async (req, res, next) => {
    const target = context(req, res);
    if (!target) return;
    const id = entryId(req);
    if (id === null) return failure(res, 404, 'unknown_memory', '这条记忆不在了。');
    try {
      if (target.home) return res.json(await homeMemory.approve(homeBridge, target.home, id));
      const entry = memory.approve(target.scope, id);
      if (!entry) return failure(res, 404, 'unknown_memory', '这条记忆不在了。');
      return res.json({ entry });
    } catch (error) {
      return answer(res, error, next);
    }
  });

  router.get('/api/memory/import-prompt', requireToken, (req, res) => {
    try {
      return res.json({ prompt: readImportPrompt() });
    } catch {
      return failure(res, 500, 'prompt_unavailable', '导入提示词读不到，请检查安装是否完整。');
    }
  });

  router.post('/api/workspaces/:id/memory/import', requireToken, async (req, res, next) => {
    const target = context(req, res);
    if (!target) return;
    const problem = importProblem(req.body);
    if (problem) return failure(res, 400, 'invalid_request', problem);

    let parsed;
    try {
      parsed = req.body.format === 'list' ? parseListImport(req.body.text) : parseWorldbook(req.body.text);
    } catch (error) {
      if (error && error.code !== 'unknown_format') return next(error);
      return failure(res, 422, 'unknown_format', req.body.format === 'list' ? error.message
        : '这份文件认不出来，请照提示词列的清单或酒馆世界书再试。');
    }
    if (parsed.items.length > IMPORT_LIMIT) {
      return failure(res, 422, 'too_many_items', `一次最多导入 ${IMPORT_LIMIT} 条，请分几次导。`);
    }

    let results;
    try {
      results = target.home
        ? await homeMemory.importEntries(homeBridge, target.home, parsed.items, req.body.dryRun === true)
        : memory.write(target.scope, parsed.items, { source: 'import', dryRun: req.body.dryRun === true });
    } catch (error) {
      return answer(res, error, next);
    }
    const counts = { inserted: 0, review: 0, duplicate: 0, rejected: 0, skipped: parsed.skipped.length };
    const shaped = results.map((result, index) => {
      const item = parsed.items[index] || {};
      if (result.inserted) {
        counts.inserted += 1;
        if (result.status === 'review') counts.review += 1;
      } else if (result.duplicate) {
        counts.duplicate += 1;
      } else {
        counts.rejected += 1;
      }
      return {
        index: parsed.indexes[index],
        content: Array.from(item.content || '').slice(0, 80).join(''),
        title: item.title === undefined ? null : item.title,
        triggers: item.triggers || [],
        result: result.inserted ? 'inserted' : result.duplicate ? 'duplicate' : 'rejected',
        status: result.inserted ? result.status : null,
        reviewReason: result.inserted ? result.reviewReason : null,
        code: result.rejected ? result.code : null,
        detail: result.rejected ? result.detail : null,
        id: result.id === undefined ? null : result.id,
      };
    });
    return res.json({ results: shaped, skipped: parsed.skipped, counts });
  });

  return router;
}

module.exports = createMemoryRouter;