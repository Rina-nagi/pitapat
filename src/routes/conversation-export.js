'use strict';

const express = require('express');
const archiveLocality = require('../lib/archive-locality');
const { pageLimit, encodeCursor, decodeCursor } = require('../lib/list-page');

function exportCursor(raw, kind, target) {
  const value = decodeCursor(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).sort().join(',') !== 'at,id,kind,target,upTo,upToAt,v') return null;
  if (value.v !== 1 || value.kind !== kind || JSON.stringify(value.target) !== JSON.stringify(target)) return null;
  if (!Number.isSafeInteger(value.upTo) || value.upTo < 0
      || !Number.isSafeInteger(value.id) || value.id < 1 || value.id > value.upTo) return null;
  for (const at of [value.at, value.upToAt])
    if (kind === 'workspace' ? !Number.isSafeInteger(at) : typeof at !== 'string' || !at) return null;
  if (value.at > value.upToAt) return null;
  return value;
}

function createConversationExportRouter({ manager, workspace, homeBridge, conversationArchive }) {
  const router = express.Router();
  const failure = (res, status, code, message) => res.status(status).json({ code, error: message });
  const local = (res, windows) => {
    const blocked = archiveLocality(homeBridge?.config?.kind, windows);
    if (blocked === 'home_required') {
      failure(res, 409, 'home_required', '这扇窗的原话存在家那台，请在家那台导出。');
      return false;
    }
    if (blocked === 'not_local') {
      failure(res, 409, 'not_local', '远端窗口的原话不在本机库，不能在这里导出。');
      return false;
    }
    return true;
  };
  const snapshot = (req, res, window, name, localSessionId) => {
    try {
      const kind = localSessionId === undefined ? 'workspace' : 'session';
      const target = kind === 'workspace' ? window.workspace : [window.id, localSessionId];
      const cursor = req.query.cursor === undefined ? null : exportCursor(req.query.cursor, kind, target);
      if (req.query.cursor !== undefined && !cursor)
        return failure(res, 400, 'invalid_cursor', '导出游标无效，请从第一页重新导出。');
      const { upTo, upToAt } = cursor || conversationArchive.exportBounds(window, localSessionId);
      const page = conversationArchive.exportPage(window, localSessionId,
        { limit: pageLimit(req.query.limit), upTo, upToAt, after: cursor });
      if (!cursor && !page.entries.length && !page.nextAfter)
        return failure(res, 409, 'archive_empty', '这个范围没有可导出的原话。');
      return res.json({ name, entries: page.entries, nextCursor: page.nextAfter
        ? encodeCursor({ v: 1, kind, target, upTo, upToAt, ...page.nextAfter }) : null });
    } catch (error) {
      if (error.code === 'archive_not_ready') return failure(res, 409, error.code, error.message);
      return failure(res, 500, 'archive_unavailable', '原话库没能读到，请稍后再试。');
    }
  };

  const needsPage = (req, res, next) => {
    if (req.query.limit === undefined && req.query.cursor === undefined)
      return failure(res, 400, 'export_needs_page', '导出要带 limit（每页最多 200），翻页带回包里的 nextCursor');
    next();
  };

  router.get('/api/workspaces/:id/conversation-export', needsPage, (req, res) => {
    const target = workspace.workspaces().find(item => item.id === req.params.id);
    if (!target) return failure(res, 404, 'unknown_workspace', '这个工作区已不在列表里，请恢复后再导出。');
    if (!local(res, manager.list().filter(window => window.workspace === target.id))) return;
    return snapshot(req, res, { workspace: target.id }, target.displayName || target.id);
  });

  router.get('/api/agents/:id/sessions/:localSessionId/conversation-export', needsPage, (req, res) => {
    const window = manager.get(req.params.id);
    if (!window) return failure(res, 404, 'unknown_window', '这扇窗已不在列表里。');
    if (!local(res, [window])) return;
    if (!window.workspace) return failure(res, 409, 'no_workspace', '这扇窗没有工作区归属，不能导出。');
    return snapshot(req, res, window, `${window.displayName || window.id}-会话`, req.params.localSessionId);
  });

  return router;
}

module.exports = createConversationExportRouter;
