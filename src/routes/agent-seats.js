const express = require('express');
const compactionWindow = require('../../kit/core/compaction/compactionWindow');
const { capabilitiesFor } = require('../lib/runner-capabilities');
const { brainOfRow, seatOfWindow } = require('../lib/runners/window-config');
const { autoWashSettings } = require('../lib/auto-wash');
const contextWindowFor = require('../lib/context-window');
const { pageLimit, encodeCursor, decodeCursor } = require('../lib/list-page');
const { uncollectedWindows } = require('../lib/uncollected-windows');

function autoCompactAvailable(runner, nativeWindow) {
  return capabilitiesFor(runner).autoCompact && compactionWindow({ nativeWindow }) !== null;
}

function windowPage(windows, query) {
  const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor);
  if (query.cursor !== undefined && (cursor?.v !== 1 || typeof cursor.after !== 'string')) return null;
  const limit = pageLimit(query.limit);
  const rest = windows.filter((cfg) => !cursor || cfg.id > cursor.after)
    .sort((left, right) => (left.id < right.id ? -1 : 1));
  const page = rest.slice(0, limit);
  return { windows: page, nextCursor: rest.length > limit ? encodeCursor({ v: 1, after: page.at(-1).id }) : null };
}

function createAgentSeatsRouter({ manager, pi, rosterStore, quotaSwaps }) {
  const router = express.Router();

  async function seatOf(cfg) {
    const contextWindow = await contextWindowFor(cfg, pi);
    const seat = {
      id: cfg.id,
      displayName: cfg.displayName,
      ...(cfg.workspaceIdentity ? { homeIdentity: cfg.workspaceIdentity } : {}),
      runner: cfg.runner,
      permissions: cfg.permissions,
      localMcp: cfg.localMcp,
      kimiCu: cfg.kimiCu,
      compactKind: cfg.compactKind,
      idleShutdown: cfg.idleShutdown !== false,
      autoCompact: cfg.autoCompact === true,
      autoCompactAvailable: cfg.transport === 'local' && autoCompactAvailable(
        cfg.runner,
        capabilitiesFor(cfg.runner).autoCompact ? contextWindow : null,
      ),
      ...autoWashSettings(cfg),
      lifetick: cfg.lifetick,
      wakeMessage: cfg.wakeMessage,
      workDir: cfg.workDir,
      workDirOverride: rosterStore.roster.find(agent => agent.id === cfg.id)?.workDir || '',
      workspace: cfg.workspace,
      model: cfg.model,
      effort: cfg.effort,
      extraArgs: cfg.extraArgs || [],
      contextLimit: cfg.contextLimit,
      contextWindow,
      ...(cfg.transport === 'local' ? { capabilities: capabilitiesFor(cfg.runner, cfg.acp?.provider), modelProvider: brainOfRow(cfg).provider } : {}),
    };
    if (cfg.transport === 'local') Object.assign(seat, seatOfWindow(cfg));
    const quotaSwap = quotaSwaps.seat(cfg.id);
    if (quotaSwap) seat.quotaSwap = quotaSwap;
    return seat;
  }

  router.get('/api/agents/seats', async (req, res) => {
    if (req.query.limit === undefined && req.query.cursor === undefined) {
      const windows = uncollectedWindows(manager.list());
      const seats = await Promise.all(windows.map(seatOf));
      return res.json(Object.fromEntries(windows.map((cfg, at) => [cfg.id, seats[at]])));
    }
    const page = windowPage(manager.list(), req.query);
    if (!page) return res.status(400).json({ code: 'invalid_cursor' });
    return res.json({ seats: await Promise.all(page.windows.map(seatOf)), nextCursor: page.nextCursor });
  });

  router.get('/api/agents/:id/seat', async (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    res.json(await seatOf(cfg));
  });

  return router;
}

module.exports = { createAgentSeatsRouter, autoCompactAvailable, contextWindowFor };
