'use strict';

// 外部记忆库的五个口子：接入提示词、点接入、看两份文件的状态、看条目快照、看召回监控。
// 只读工作区里那两份文件；只写名册那一行 memory.external（走 workspace-memory-switches 的 write）。
const path = require('node:path');
const express = require('express');
const archiveLocality = require('../lib/archive-locality');
const expandTilde = require('../lib/expand-tilde');
const { memoryExternal } = require('../lib/workspace-validation');
const { createWorkspaceMemorySwitches } = require('../lib/workspace-memory-switches');
const { buildPrompt, KINDS } = require('../lib/external-memory-prompt');
const { readEntries, readRecalls, readSummary } = require('../lib/external-memory-files');
const { readEntryPage } = require('../lib/external-memory-pages');

const ABSENT = '这个工作区已不在列表里。';
const UNREADABLE = { code: 'external_unreadable', error: '外部记忆库的这份文件暂时读不了，请稍后再试。' };
const LOCALITY = {
  home_required: '这个工作区在家里那台，请在家那台接外部记忆库。',
  not_local: '这个工作区有窗口不在本机，这台看不到它的外部记忆库。',
};

function createExternalMemoryRouter({ rosterStore, manager, homeBridge, switches, promptOf = buildPrompt }) {
  const router = express.Router();
  const store = switches || createWorkspaceMemorySwitches({ rosterStore, manager });
  const find = (id) => rosterStore.workspaces.find((row) => row.id === id) || null;
  const platform = process.platform === 'win32' ? 'windows' : 'posix';

  // 只判窗口在不在这台；回包的人话这几个口子自己写。
  const blocked = (res, id) => {
    const code = archiveLocality(homeBridge?.config?.kind,
      manager.list().filter((window) => window.workspace === id));
    if (!code) return false;
    res.status(409).json({ code, error: LOCALITY[code] });
    return true;
  };

  const target = (req, res) => {
    const space = find(req.params.id);
    if (!space) {
      res.status(404).json({ error: ABSENT });
      return null;
    }
    return blocked(res, space.id) ? null : space;
  };

  async function shape(space) {
    const external = memoryExternal(space.memory);
    const summary = await readSummary(space.workDir);
    return {
      workspace: space.id,
      started: !!external,
      since: external ? external.since : null,
      connectedAt: external ? external.connectedAt : null,
      entries: summary.entries,
      recalls: summary.recalls,
    };
  }

  router.get('/api/workspaces/:id/memory/external/prompt', (req, res) => {
    const space = target(req, res);
    if (!space) return undefined;
    const kind = req.query.kind;
    if (!KINDS.includes(kind)) return res.status(400).json({ error: '「kind」只能是 claude、pi 或 other。' });
    try {
      const prompt = promptOf({ kind, platform, workDir: path.resolve(expandTilde(space.workDir)) });
      return res.json({ workspace: space.id, kind, platform, prompt });
    } catch {
      return res.status(500).json({ code: 'prompt_unavailable', error: '接入提示词暂时拿不出来，请稍后再试。' });
    }
  });

  router.post('/api/workspaces/:id/memory/external/start', (req, res) => {
    const space = target(req, res);
    if (!space) return undefined;
    const body = req.body;
    if (body && (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)) {
      return res.status(400).json({ error: '正文要是空的。' });
    }
    // since 只在这一点写：写过就不动。
    if (!memoryExternal(space.memory)) {
      const result = store.write(space.id, { external: { since: new Date().toISOString() } });
      if (!result.ok) return res.status(result.status).json({ error: result.error });
    }
    return shape(find(space.id)).then((value) => res.json(value))
      .catch(() => res.status(500).json(UNREADABLE));
  });

  router.get('/api/workspaces/:id/memory/external', (req, res) => {
    const space = target(req, res);
    if (!space) return undefined;
    return shape(space).then((value) => res.json(value)).catch(() => res.status(500).json(UNREADABLE));
  });

  router.get('/api/workspaces/:id/memory/external/entries', (req, res) => {
    const space = target(req, res);
    if (!space) return undefined;
    const cursor = 'cursor' in req.query ? req.query.cursor : null;
    return readEntryPage(space.workDir, space.id, { cursor, limit: req.query.limit })
      .then((value) => res.json(value))
      .catch((error) => {
        if (error.code === 'invalid_cursor') return res.status(400).json({ code: error.code, error: error.message });
        if (error.code === 'snapshot_changed') return res.status(409).json({ code: error.code, error: error.message });
        return res.status(500).json(UNREADABLE);
      });
  });

  router.get('/api/workspaces/:id/memory/external/recall-log', (req, res) => {
    const space = target(req, res);
    if (!space) return undefined;
    const requested = typeof req.query.limit === 'string' && /^\d+$/.test(req.query.limit) ? Number(req.query.limit) : 0;
    const limit = Math.min(requested || 50, 200);
    return readEntries(space.workDir, space.id)
      .then((snapshot) => readRecalls(space.workDir, limit, snapshot.entries))
      .then((value) => res.json(value))
      .catch(() => res.status(500).json(UNREADABLE));
  });

  return router;
}

module.exports = { createExternalMemoryRouter };