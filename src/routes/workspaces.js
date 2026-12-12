'use strict';

const crypto = require('node:crypto');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { expandTilde } = require('../config');
const { mouseNameOf } = require('../lib/identity');
const { mouseNameError, withWorkspaceMouseName } = require('../lib/mouse-name');
const { conversationRelay, conversationRelayPatchError, isCompanionWorkspace } = require('../lib/workspace-validation');
const { defaultCompactKind } = require('../lib/window-validation');
const { createWorkspaceArchive } = require('../lib/workspace-archive');
const { pageLimit, encodeCursor, decodeCursor } = require('../lib/list-page');
const { uncollectedWindows } = require('../lib/uncollected-windows');
const workspaceAvatarPath = require('../lib/workspace-avatar-path');
const workspaceCallBackgroundPath = require('../lib/workspace-call-background-path');
const WorkspaceCreate = require('../lib/workspace-create');
const { deriveWorkspaceIdentity, takenHomeIdentityNames } = require('../lib/home-identity');
const { createWorkspaceDocsRouter } = require('./workspace-docs');

function restoreFailure(error, rollbackError) {
  if (rollbackError) return { status: 500, body: { error: `工作区恢复失败，回滚也失败：${rollbackError.message}` } };
  if (error.code === 'mousecrew_not_plain_directory') {
    return { status: 409, body: { error: `工作区恢复失败：${error.message}`, code: error.code } };
  }
  return { status: 500, body: { error: `工作区恢复失败：${error.message}` } };
}

function createWorkspacesRouter({
  manager, rosterStore, validateConfig, config, sideQueue, mainAgent, lifetick, homeFilesSync, workspaceBrain, say = () => {},
}) {
  const router = express.Router();
  const archives = createWorkspaceArchive({ dataDir: path.dirname(config.dbPath || config.tokenFile) });
  const creator = new WorkspaceCreate({ rosterStore, validateConfig, say });
  router.use(createWorkspaceDocsRouter({ rosterStore, homeFilesSync, mainAgent, workspaceBrain }));
  router.use(require('./workspace-hooks').createWorkspaceHooksRouter({ rosterStore, manager }));

  function visible(workspace) {
    const {
      mouse, env: _env, conversationRelay: _relay, activeMain: _activeMain, companion: _companion,
      ...publicWorkspace
    } = workspace;
    const relay = conversationRelay(workspace);
    const companionWorkspace = isCompanionWorkspace(workspace);
    const windows = manager.list().filter(agent => agent.workspace === workspace.id);
    return {
      ...publicWorkspace,
      ...(relay ? { conversationRelay: relay } : {}),
      companion: companionWorkspace,
      defaultCompactKind: defaultCompactKind({ companionWorkspace }),
      ...(companionWorkspace ? { activeMain: manager.activeCompanionWindow(windows)?.id || null } : {}),
      mouseName: mouseNameOf(workspace),
      lockedMouse: mouse?.displayName || null,
      windows: uncollectedWindows(windows).map(agent => agent.id),
    };
  }

  const validDisplayName = WorkspaceCreate.validDisplayName;

  function workspacePatchError(workspace, body) {
    if (!workspace) return null;
    if (Object.hasOwn(body, 'companion')) {
      if (typeof body.companion !== 'boolean') return { status: 400, error: '「companion」要是 true 或 false。' };
      if (body.companion && workspace.mouse) {
        return { status: 409, error: '这个工作区已锁定，只能开一扇主窗，不能开启陪伴。' };
      }
      const mains = manager.list().filter(window => window.workspace === workspace.id && !window.side).length;
      if (!body.companion && mains > 1) {
        return { status: 409, error: `这个工作区开着 ${mains} 扇主窗，先关到只剩一扇再关陪伴。` };
      }
    }
    const next = Object.hasOwn(body, 'companion') ? { ...workspace, companion: body.companion } : workspace;
    const error = Object.hasOwn(body, 'conversationRelay') ? conversationRelayPatchError(next, body.conversationRelay) : null;
    return error ? { status: 400, error } : null;
  }

  const resolvedDirectory = WorkspaceCreate.resolvedDirectory;
  const workspaceValidationErrors = WorkspaceCreate.validationErrors;

  function archiveSummary(record) {
    return {
      id: record.id,
      workspaceId: record.workspace.id,
      workspaceName: record.workspace.displayName,
      mouseName: mouseNameOf(record.workspace),
      workDir: record.workspace.workDir,
      windowCount: record.windows.length,
      archivedAt: record.archivedAt,
      restoredAt: record.restoredAt,
      workDirExists: fs.existsSync(expandTilde(record.workspace.workDir)),
      active: rosterStore.workspaces.some(item => item.id === record.workspace.id),
      avatarSkipped: record.avatarSkipped === true,
    };
  }

  function restoreRoster(originalRoster, originalWorkspaces, workspaceId) {
    rosterStore.commitRoster(originalRoster, originalWorkspaces, (agents) => {
      const restored = agents.filter(agent => agent.workspace === workspaceId);
      for (const agent of restored) {
        if (manager.get(agent.id)) manager.updateConfig(agent.id, agent, false);
        else if (!manager.add(agent)) throw new Error(`window rollback failed: ${agent.id}`);
      }
    });
  }

  function removeRestoredWindows(ids) {
    for (const id of ids) {
      if (!manager.get(id)) continue;
      manager.prepareRemove(id);
      if (!manager.remove(id)) throw new Error(`restored window rollback failed: ${id}`);
    }
  }

  function insertRows(current, rows, indexes) {
    const next = [...current];
    rows.map((row, at) => ({ row, index: indexes[at] })).sort((left, right) => left.index - right.index)
      .forEach(({ row, index }) => next.splice(Math.min(index, next.length), 0, { ...row }));
    return next;
  }

  router.get('/api/workspaces', (req, res) => {
    res.json({ workspaces: rosterStore.workspaces.map(visible) });
  });

  router.post('/api/workspaces', (req, res) => {
    const { displayName, workDir } = req.body || {};
    let next;
    try { next = creator.prepare({ id: crypto.randomUUID(), displayName, workDir }); }
    catch (error) { return res.status(error.statusCode).json({ error: error.message }); }
    if (config.homeBridge?.kind === 'mousecrew') {
      // A member of a mousecrew home never keeps a workspace address-less: derive
      // its home identity now, fall back to manual claiming if it does not fit.
      const attempt = { ...next, homeIdentity: deriveWorkspaceIdentity(next, takenHomeIdentityNames(rosterStore.workspaces, rosterStore.roster)) };
      const plainErrors = validateConfig(rosterStore.roster, [...rosterStore.workspaces, next]).errors;
      if (validateConfig(rosterStore.roster, [...rosterStore.workspaces, attempt]).errors.length === plainErrors.length) {
        next.homeIdentity = attempt.homeIdentity;
      } else {
        say('warn', `工作区 ${next.id} 派生家里身份写不进名册，这次跳过`);
      }
    }
    try { creator.commit(next); }
    catch (error) {
      return res.status(error.statusCode).json({ error: error.message, ...(error.details ? { details: error.details } : {}) });
    }
    return res.status(201).json({ workspace: visible(next) });
  });

  router.patch('/api/workspaces/:id', (req, res) => {
    const body = req.body;
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
    if (!keys.length || keys.some(key => !['displayName', 'mouseName', 'conversationRelay', 'companion'].includes(key))) {
      return res.status(400).json({ error: '可以修改工作区名字、agent 名字、对话接力和陪伴开关。' });
    }
    const relayPatch = Object.hasOwn(body, 'conversationRelay');
    const workspace = rosterStore.workspaces.find(item => item.id === req.params.id);
    const patchError = workspacePatchError(workspace, body);
    if (patchError) return res.status(patchError.status).json({ error: patchError.error });
    if (Object.hasOwn(body, 'displayName') && !validDisplayName(body.displayName)) {
      return res.status(400).json({ error: '请填写工作区名字（最多120个字符）。' });
    }
    if (Object.hasOwn(body, 'mouseName') && mouseNameError(body.mouseName)) {
      return res.status(400).json({ error: '请填写 agent 名字（最多64个字符，不能包含 @ 或换行）。' });
    }
    if (!workspace) return res.status(404).json({ error: '没有这个工作区。' });
    const oldMouseName = mouseNameOf(workspace);
    let nextWorkspace = { ...workspace, ...(Object.hasOwn(body, 'companion') ? { companion: body.companion } : {}) };
    if (Object.hasOwn(body, 'displayName')) nextWorkspace.displayName = body.displayName.trim();
    if (relayPatch) {
      nextWorkspace.conversationRelay = { ...conversationRelay(nextWorkspace), ...body.conversationRelay };
    }
    if (Object.hasOwn(body, 'mouseName')) {
      const mouseName = body.mouseName.trim();
      if (workspace.mouse) {
        nextWorkspace.mouse = { ...workspace.mouse, displayName: mouseName };
        delete nextWorkspace.mouseName;
      } else {
        nextWorkspace = withWorkspaceMouseName(nextWorkspace, mouseName);
      }
    }
    const nextRoster = rosterStore.roster.map((agent) => {
      if (workspace.mouse || agent.workspace !== workspace.id || agent.side) return agent;
      const displayName = agent.displayName || agent.id;
      return Object.hasOwn(body, 'mouseName') && displayName === oldMouseName
        ? { ...agent, displayName: body.mouseName.trim() } : agent;
    });
    const nextWorkspaces = rosterStore.workspaces.map(item => (
      item.id === workspace.id ? nextWorkspace : item
    ));
    const baseline = validateConfig(rosterStore.roster, rosterStore.workspaces).errors;
    const errors = workspaceValidationErrors(
      validateConfig(nextRoster, nextWorkspaces).errors, baseline, workspace.id,
      nextRoster.filter(agent => agent.workspace === workspace.id).map(agent => agent.id),
    );
    if (errors.length) return res.status(400).json({ error: '工作区配置无效。', details: errors });
    try {
      rosterStore.commitRoster(nextRoster, nextWorkspaces, (agents) => {
        for (const agent of agents.filter(item => item.workspace === workspace.id)) {
          if (!manager.updateConfig(agent.id, agent, false)) throw new Error('window disappeared');
        }
      });
      if (Object.hasOwn(body, 'companion') && !body.companion) manager.companionActive()?.clear(workspace.id);
    } catch {
      return res.status(500).json({ error: '工作区设置未能保存，请重试。' });
    }
    return res.json({ workspace: visible(nextWorkspace) });
  });

  router.post('/api/workspaces/:id/archive', (req, res) => {
    const workspace = rosterStore.workspaces.find(item => item.id === req.params.id);
    if (!workspace) return res.status(404).json({ error: '没有这个工作区。' });
    if (rosterStore.workspaces.length === 1) {
      return res.status(409).json({ error: '至少要保留一个工作区。', code: 'last_workspace' });
    }
    if (mainAgent.read().workspace === workspace.id) {
      return res.status(409).json({ error: '主 agent 所在工作区不能归档，请先更换主 agent。', code: 'main_agent_workspace' });
    }
    const windows = rosterStore.roster.filter(agent => agent.workspace === workspace.id);
    const nonLocal = windows.filter(agent => (agent.transport || 'local') !== 'local').map(agent => agent.id);
    if (nonLocal.length) {
      return res.status(409).json({ error: '这个工作区还有非本地窗口。', code: 'window_not_local', windows: nonLocal });
    }
    if (sideQueue.workspaceBusy(workspace.id)) {
      return res.status(409).json({ error: '这个工作区还有副窗在排队。', code: 'workspace_queued' });
    }
    const blocked = windows.map(agent => ({ id: agent.id, result: manager.prepareRemove(agent.id) }))
      .filter(({ result }) => !result.ok);
    const failed = blocked.filter(({ result }) => result.code === 'session_save_failed');
    if (blocked.length) return res.status(failed.length ? 500 : 409).json({
      error: failed.length ? '窗口的会话记录未能保存，工作区没有归档。' : '这个工作区还有窗口正在工作。',
      code: failed.length ? 'session_save_failed' : 'workspace_busy',
      windows: blocked.map(({ id }) => id),
      ...(failed.length ? { systemCodes: Object.fromEntries(failed.map(({ id, result }) => [id, result.systemCode])) } : {}),
    });
    const original = { roster: [...rosterStore.roster], workspaces: [...rosterStore.workspaces] };
    const nextRoster = original.roster.filter(agent => agent.workspace !== workspace.id);
    const nextWorkspaces = original.workspaces.filter(item => item.id !== workspace.id);
    const baseline = validateConfig(original.roster, original.workspaces).errors;
    const errors = workspaceValidationErrors(
      validateConfig(nextRoster, nextWorkspaces).errors, baseline, workspace.id,
      windows.map(window => window.id),
    );
    if (errors.length) return res.status(400).json({ error: '归档后的名册无效。', details: errors });
    for (const window of windows) manager.runtime(window.id).stop();

    let record;
    try {
      record = archives.create({
        workspace: { ...workspace },
        workspaceIndex: original.workspaces.findIndex(item => item.id === workspace.id),
        windows: windows.map(window => ({ ...window })),
        windowIndexes: windows.map(window => original.roster.findIndex(item => item.id === window.id)),
        avatarPath: workspaceAvatarPath(workspace.workDir),
        callBackgroundPath: workspaceCallBackgroundPath(workspace.workDir),
      });
    } catch {
      return res.status(500).json({ error: '工作区归档文件未能写成，请重试。', code: 'archive_write_failed' });
    }
    try {
      rosterStore.commitRoster(nextRoster, nextWorkspaces, () => {
        for (const window of windows) {
          if (!manager.remove(window.id)) throw new Error(`window became busy: ${window.id}`);
        }
      });
      for (const window of windows) lifetick?.cancel(window.id);
    } catch (error) {
      let rollbackError = null;
      try { restoreRoster(original.roster, original.workspaces, workspace.id); }
      catch (rollback) { rollbackError = rollback; }
      try { archives.remove(record.id); } catch (rollback) { rollbackError ||= rollback; }
      if (rollbackError) {
        return res.status(500).json({ error: `工作区归档失败，回滚也失败：${rollbackError.message}` });
      }
      return res.status(500).json({ error: `工作区归档失败：${error.message}` });
    }
    return res.json({ archive: archiveSummary(record) });
  });

  router.get('/api/workspace-archives', (req, res) => {
    const cursor = req.query.cursor === undefined ? null : decodeCursor(req.query.cursor);
    if (req.query.cursor !== undefined && cursor === null) {
      return res.status(400).json({ code: 'invalid_cursor' });
    }
    let page;
    try {
      page = archives.page({ cursor, limit: pageLimit(req.query.limit) });
    } catch (error) {
      if (error.code === 'invalid_cursor') return res.status(400).json({ code: 'invalid_cursor' });
      return res.status(500).json({ error: '归档列表读不到，请重试。' });
    }
    return res.json({
      archives: page.entries.map(({ id, record }) => (record ? archiveSummary(record) : { id, unreadable: true })),
      nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null,
    });
  });

  router.post('/api/workspace-archives/:id/restore', (req, res) => {
    let record;
    try { record = archives.read(req.params.id); }
    catch { return res.status(422).json({ error: '归档文件读不出来。', code: 'archive_unreadable' }); }
    if (record.restoredAt) {
      return res.status(409).json({ error: '这个归档已经恢复过了。', code: 'already_restored' });
    }
    const activeIds = new Set(rosterStore.roster.map(agent => agent.id));
    const collisions = record.windows.map(window => window.id).filter(id => activeIds.has(id));
    if (rosterStore.workspaces.some(item => item.id === record.workspace.id) || collisions.length) {
      return res.status(409).json({ error: '这个工作区或它的窗口已经在名册里。', code: 'already_active', windows: collisions });
    }
    let directory;
    try {
      directory = fs.realpathSync(expandTilde(record.workspace.workDir));
      if (!fs.statSync(directory).isDirectory()) throw new Error('not a directory');
    } catch {
      return res.status(409).json({ error: '工作区文件夹已经不存在。', code: 'workdir_missing' });
    }
    if (rosterStore.workspaces.some(item => resolvedDirectory(item.workDir) === directory)) {
      return res.status(409).json({ error: '工作区文件夹已经被别的工作区占用。', code: 'workdir_taken' });
    }
    const originalRoster = [...rosterStore.roster];
    const originalWorkspaces = [...rosterStore.workspaces];
    const restoredWindows = record.windows.map(window => (
      window.side ? { ...window, side: { ...window.side, collected: true } } : window
    ));
    const archiveErrors = validateConfig(restoredWindows, [record.workspace]).errors;
    if (archiveErrors.length) {
      return res.status(422).json({ error: '归档里的工作区配置无效。', code: 'archive_unreadable' });
    }
    const nextRoster = insertRows(originalRoster, restoredWindows, record.windowIndexes);
    const nextWorkspaces = insertRows(originalWorkspaces, [record.workspace], [record.workspaceIndex]);
    const errors = workspaceValidationErrors(
      validateConfig(nextRoster, nextWorkspaces).errors,
      validateConfig(originalRoster, originalWorkspaces).errors,
      record.workspace.id, restoredWindows.map(window => window.id),
    );
    if (errors.length) {
      return res.status(409).json({ error: '这个工作区和当前名册冲突。', code: 'roster_conflict', details: errors });
    }
    const addedIds = [];
    let rollbackImages = () => {};
    try {
      rollbackImages = archives.restoreImages(record, directory);
      rosterStore.commitRoster(nextRoster, nextWorkspaces, (agents) => {
        for (const agent of agents.filter(item => item.workspace === record.workspace.id)) {
          if (!manager.add(agent)) throw new Error(`window already exists: ${agent.id}`);
          addedIds.push(agent.id);
        }
      });
      archives.markRestored(record.id);
    } catch (error) {
      let rollbackError = null;
      try {
        removeRestoredWindows(addedIds);
        rosterStore.commitRoster(originalRoster, originalWorkspaces, () => {});
      } catch (rollback) { rollbackError = rollback; }
      try { rollbackImages(); } catch (rollback) { rollbackError ||= rollback; }
      const failure = restoreFailure(error, rollbackError);
      return res.status(failure.status).json(failure.body);
    }
    return res.json({ archive: archiveSummary(archives.read(record.id)), workspace: visible(record.workspace) });
  });

  return router;
}

module.exports = { createWorkspacesRouter };
