'use strict';

const crypto = require('node:crypto');
const express = require('express');
const {
  isObject, validateName, checkedExternalUrl, validateSecretMap,
  publicEntry, publicEntries,
} = require('../lib/external-mcp-entry');

const FIELDS = new Set([
  'name', 'type', 'command', 'args', 'env', 'url', 'headers', 'enabled', 'workspaceIds',
]);
const CREATE_FIELDS = new Set([...FIELDS, 'workspaceId']);
const UPDATE_FIELDS = new Set([...FIELDS, 'removeEnv', 'removeHeaders']);

function invalid(field = null) {
  const error = new Error('invalid external MCP request');
  error.code = 'invalid_request';
  error.field = field;
  return error;
}

function hasOnly(body, allowed) {
  return isObject(body) && Object.keys(body).every(key => allowed.has(key));
}

function mergedSecrets(existing, input, remove, kind) {
  const next = { ...existing };
  if (input !== undefined) {
    const problem = validateSecretMap(input, kind);
    if (problem) throw invalid(kind);
    for (const [name, value] of Object.entries(input)) {
      if (value === '') {
        if (!Object.hasOwn(next, name)) next[name] = '';
      } else next[name] = value;
    }
  }
  if (remove !== undefined) {
    if (!Array.isArray(remove) || remove.some(name => typeof name !== 'string')) throw invalid(kind);
    for (const name of remove) delete next[name];
  }
  return next;
}

function workspaceList(value, existing, workspaceExists) {
  if (value === undefined) return [...existing];
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id)) throw invalid('workspaceIds');
  const ids = [...new Set(value)];
  if (ids.some(id => !workspaceExists(id))) throw invalid('workspaceIds');
  return ids;
}

function buildEntry(body, existing, entries, workspaceExists) {
  const type = body.type ?? existing?.type;
  if (!['command', 'url'].includes(type)) throw invalid('type');
  const entry = {
    id: existing?.id || crypto.randomUUID(),
    name: body.name ?? existing?.name,
    enabled: body.enabled ?? existing?.enabled ?? true,
    workspaceIds: workspaceList(body.workspaceIds, existing?.workspaceIds || [], workspaceExists),
    type,
    command: '',
    args: [],
    env: {},
    url: '',
    headers: {},
  };
  if (typeof entry.enabled !== 'boolean') throw invalid('enabled');
  const nameProblem = validateName(entry.name, entries, entry.id);
  if (nameProblem) throw invalid('name');
  if (type === 'command') {
    entry.command = body.command ?? existing?.command;
    if (typeof entry.command !== 'string' || !entry.command.trim()) throw invalid('command');
    if (body.args !== undefined) {
      if (!Array.isArray(body.args) || body.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
        throw invalid('args');
      }
      entry.args = [...body.args];
    } else entry.args = [...(existing?.args || [])];
    entry.env = mergedSecrets(existing?.env || {}, body.env, body.removeEnv, 'env');
  } else {
    entry.url = body.url ?? existing?.url;
    if (!checkedExternalUrl(entry.url)) throw invalid('url');
    entry.headers = mergedSecrets(existing?.headers || {}, body.headers, body.removeHeaders, 'headers');
    if (existing?.oauth) entry.oauth = existing.oauth;
  }
  return entry;
}

function createExternalMcpSettingsRouter({ store, hub, manager, requireToken, workspaces } = {}) {
  const router = express.Router();
  router.use('/api/mcp/external', requireToken);

  const workspaceExists = id => (
    (manager?.list?.() || []).some(agent => agent.workspace === id)
    || (workspaces?.() || []).some(workspace => workspace.id === id)
  );
  const reply = (res, entries, extra = {}) => res.json({
    entries: publicEntries(entries, (id, entry) => hub.statusFor(id, entry)),
    ...extra,
  });
  const failed = (res, error) => {
    if (error?.code === 'invalid_request') {
      return res.status(400).json({ error: 'invalid_request', field: error.field || null });
    }
    if (error?.code === 'external_mcp_file_unsafe') {
      return res.status(409).json({ error: 'external_mcp_file_unsafe' });
    }
    if (error?.code === 'not_found') return res.status(404).json({ error: 'not_found' });
    return res.status(500).json({ error: 'external_mcp_write_failed' });
  };
  const change = (res, mutate) => {
    try {
      const entries = store.update(mutate);
      hub.sync();
      return reply(res, entries);
    } catch (error) {
      return failed(res, error);
    }
  };

  router.get('/api/mcp/external', (_req, res) => {
    const snapshot = store.read();
    if (snapshot.error) return res.json({ entries: [], error: 'external_mcp_file_unsafe' });
    const notice = snapshot.claudeCodeImport;
    return reply(res, snapshot.entries, notice?.count > 0 && !notice.seen ? { imported: { count: notice.count } } : {});
  });

  router.post('/api/mcp/external/import-notice/seen', (_req, res) => {
    try {
      store.markImportSeen();
      return res.json({ ok: true });
    } catch (error) {
      return failed(res, error);
    }
  });

  router.post('/api/mcp/external', (req, res) => {
    if (!hasOnly(req.body, CREATE_FIELDS)) return failed(res, invalid());
    return change(res, entries => {
      const entry = buildEntry(req.body, null, entries, workspaceExists);
      if (req.body.workspaceId !== undefined) {
        if (!workspaceExists(req.body.workspaceId)) throw invalid('workspaceId');
        entry.workspaceIds = [req.body.workspaceId];
      }
      return [...entries, entry];
    });
  });

  router.patch('/api/mcp/external/:id', (req, res) => {
    if (!hasOnly(req.body, UPDATE_FIELDS)) return failed(res, invalid());
    return change(res, entries => {
      const index = entries.findIndex(entry => entry.id === req.params.id);
      if (index < 0) throw Object.assign(new Error('not found'), { code: 'not_found' });
      entries[index] = buildEntry(req.body, entries[index], entries, workspaceExists);
      return entries;
    });
  });

  router.delete('/api/mcp/external/:id', (req, res) => change(res, (entries) => {
    const next = entries.filter(entry => entry.id !== req.params.id);
    if (next.length === entries.length) throw Object.assign(new Error('not found'), { code: 'not_found' });
    return next;
  }));

  router.put('/api/mcp/external/:id/enabled', (req, res) => {
    if (!hasOnly(req.body, new Set(['enabled'])) || typeof req.body.enabled !== 'boolean') {
      return failed(res, invalid('enabled'));
    }
    return change(res, (entries) => {
      const entry = entries.find(item => item.id === req.params.id);
      if (!entry) throw Object.assign(new Error('not found'), { code: 'not_found' });
      entry.enabled = req.body.enabled;
      return entries;
    });
  });

  router.put('/api/mcp/external/:id/workspaces/:workspaceId', (req, res) => {
    if (!hasOnly(req.body, new Set(['enabled'])) || typeof req.body.enabled !== 'boolean') {
      return failed(res, invalid('enabled'));
    }
    if (!workspaceExists(req.params.workspaceId)) return failed(res, invalid('workspaceId'));
    return change(res, (entries) => {
      const entry = entries.find(item => item.id === req.params.id);
      if (!entry) throw Object.assign(new Error('not found'), { code: 'not_found' });
      const ids = new Set(entry.workspaceIds);
      if (req.body.enabled) ids.add(req.params.workspaceId);
      else ids.delete(req.params.workspaceId);
      entry.workspaceIds = [...ids];
      return entries;
    });
  });

  return router;
}

module.exports = createExternalMcpSettingsRouter;
module.exports.buildEntry = buildEntry;
module.exports.hasOnly = hasOnly;