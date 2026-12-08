'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { capabilitiesFor } = require('../../../src/lib/runner-capabilities');
const sessions = require('../../../src/lib/runners/retract-sessions');
const roundRows = require('./round-rows');

function archivedIds(archive, windowId) {
  if (!archive.ready) throw new Error('archive_not_ready');
  let files;
  try { files = fs.readdirSync(archive.directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return new Set(); throw error; }
  const ids = new Set();
  for (const file of files) {
    if (!file.name.endsWith('.jsonl')) continue;
    const scope = { partition: '', workspaceId: file.name.slice(0, -6) };
    const content = fs.readFileSync(path.join(archive.directory, file.name), 'utf8');
    const entries = [];
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || entry.windowId !== windowId || !Number.isSafeInteger(entry.messageId)) continue;
      entries.push(entry);
    }
    for (const id of archive.repository.archiveMessageIds(entries, scope)) {
      if (id !== null) ids.add(id);
    }
  }
  return ids;
}

function buildLocator(content, runner) {
  try { return sessions[runner].locator(content); } catch { return null; }
}

function candidateOf(row, { runtime, cfg, archived }) {
  if (archived.has(row.id)) return null;
  let data;
  try { data = JSON.parse(row.metadata || '{}'); } catch { return null; }
  const marker = data?.retractBoundary;
  if (!data || data.source === 'telegram' || data.type === 'command' || data.interjection
      || data.localSessionId !== runtime.localSessionId || !marker
      || marker.runner !== (cfg.runner || 'claude')
      || (marker.sessionId && marker.sessionId !== runtime.sessionId)) return null;
  return { data, marker };
}

function inspect({ manager, store, archive }, id) {
  const cfg = manager.get(id);
  if (!cfg) return { reason: 'window_not_found', rows: [], candidates: [] };
  if (cfg.transport !== 'local' || cfg.bridged || !capabilitiesFor(cfg.runner).retract) {
    return { reason: 'unsupported_window', rows: [], candidates: [] };
  }
  const runtime = manager.runtime(id);
  const rows = store.msg.all.all(`dm-${id}`);
  if (!runtime.localSessionId) return { reason: 'no_session', rows, candidates: [] };
  let archived, content;
  try {
    archived = archivedIds(archive, id);
    const sessionFile = runtime.currentSessionFile();
    if (!sessionFile) return { reason: 'session_unavailable', rows, candidates: [] };
    content = fs.readFileSync(sessionFile);
  } catch {
    return { reason: 'session_unavailable', rows, candidates: [] };
  }
  const candidates = [];
  let locate;
  for (const row of rows) {
    const candidate = candidateOf(row, { runtime, cfg, archived });
    if (!candidate) continue;
    const { marker, data } = candidate;
    if (locate === undefined) locate = buildLocator(content, marker.runner);
    if (!locate) break;
    try {
      locate(marker.boundary);
      if (roundRows.select(rows, row).some(item => archived.has(item.id))) continue;
    } catch { continue; }
    candidates.push({ row, metadata: data });
  }
  return { rows, candidates, archived, runtime, cfg, content };
}

module.exports = { archivedIds, inspect };
