'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { capabilitiesFor } = require('./runner-capabilities');
const sessions = require('./runners/retract-sessions');
const roundRows = require('./round-rows');
const roundHistory = require('./round-history');

const archiveFiles = new Map();

function archiveEntries(file) {
  const stat = fs.statSync(file);
  const cached = archiveFiles.get(file);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.entries;
  const entries = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && Number.isSafeInteger(entry.messageId)) entries.push(entry);
    } catch {}
  }
  archiveFiles.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, entries });
  return entries;
}

function archivedIds(archive, windowId, messageIds) {
  if (!archive.ready) throw new Error('archive_not_ready');
  let files;
  try { files = fs.readdirSync(archive.directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return new Set(); throw error; }
  const ids = new Set();
  for (const file of files) {
    if (!file.name.endsWith('.jsonl')) continue;
    const scope = { partition: '', workspaceId: file.name.slice(0, -6) };
    const entries = archiveEntries(path.join(archive.directory, file.name)).filter(entry => entry.windowId === windowId);
    const mapped = archive.repository.archiveMessageIdsFor(entries, scope, messageIds);
    for (const id of mapped) {
      if (id !== null) ids.add(id);
    }
  }
  return ids;
}

function buildLocator(content, runner) {
  try { return sessions[runner].locator(content); } catch { return null; }
}

function candidateOf(row, { runtime, cfg, archived, parse }) {
  if (archived.has(row.id)) return null;
  let data;
  try { data = parse(row); } catch { return null; }
  const marker = data?.retractBoundary;
  if (!data || data.source === 'telegram' || data.type === 'command' || data.interjection
      || data.localSessionId !== runtime.localSessionId || !marker
      || marker.runner !== (cfg.runner || 'claude')
      || (marker.sessionId && marker.sessionId !== runtime.sessionId)) return null;
  return { data, marker };
}

function inspect({ manager, store, archive, warn, parse = roundRows.createParser(), targetId }, id) {
  const cfg = manager.get(id);
  if (!cfg) return { reason: 'window_not_found', rows: [], candidates: [] };
  if (cfg.transport !== 'local' || cfg.bridged || !capabilitiesFor(cfg.runner).retract) {
    return { reason: 'unsupported_window', rows: [], candidates: [] };
  }
  const runtime = manager.runtime(id);
  if (!runtime.localSessionId) return { reason: 'no_session', rows: [], candidates: [] };
  const channel = `dm-${id}`;
  const rows = roundHistory.read({ store, channel, runtime, parse, targetId, warn: reason => warn?.(id, reason) });
  let archived, content;
  try {
    archived = archivedIds(archive, id, [...new Set([...rows.map(row => row.id), targetId])]);
    const sessionFile = runtime.currentSessionFile();
    if (!sessionFile) return { reason: 'session_unavailable', rows, candidates: [] };
    content = fs.readFileSync(sessionFile);
  } catch {
    return { reason: 'session_unavailable', rows, candidates: [] };
  }
  const candidates = [];
  let locate;
  for (const row of rows) {
    if (row.id !== targetId) continue;
    const candidate = candidateOf(row, { runtime, cfg, archived, parse });
    if (!candidate) continue;
    const { marker, data } = candidate;
    if (locate === undefined) locate = buildLocator(content, marker.runner);
    if (!locate) break;
    try {
      locate(marker.boundary);
      if (roundRows.select(rows, row, parse).some(item => archived.has(item.id))) continue;
    } catch { continue; }
    candidates.push({ row, metadata: data });
  }
  return { rows, candidates, archived, runtime, cfg, content, parse };
}

function invalidMetadata(before) {
  try {
    for (const row of before.rows) roundRows.metadata(row, before.parse);
    return false;
  } catch { return true; }
}

function unsafeAttachments(store, id, before, selected) {
  const rows = roundRows.select(before.rows, selected.row, before.parse);
  if (!rows.some(row => {
    const items = before.parse(row)?.attachments;
    return Array.isArray(items) && items.length > 0;
  })) return false;
  return !!store.db.prepare(`SELECT 1 FROM messages WHERE channel = ? AND CASE
    WHEN metadata IS NULL OR metadata = '' THEN 0
    WHEN json_valid(metadata) THEN json_type(metadata) != 'object'
    ELSE 1 END LIMIT 1`).get(`dm-${id}`);
}

function invalidRetainedMetadata(store, id, messageIds) {
  return !!store.db.prepare(`SELECT id FROM messages
    WHERE channel = ? AND id NOT IN (SELECT value FROM json_each(?)) AND metadata IS NOT NULL AND metadata != ''
      AND CASE WHEN json_valid(metadata) THEN json_type(metadata) = 'null' OR EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_type(metadata, '$.attachments') = 'array'
          THEN json_extract(metadata, '$.attachments') ELSE '[]' END) WHERE type = 'null'
      ) ELSE 1 END LIMIT 1`).get(`dm-${id}`, JSON.stringify(messageIds));
}

module.exports = { archivedIds, candidateOf, inspect, invalidMetadata, unsafeAttachments, invalidRetainedMetadata };
