'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const selectClaudeDeferredToolRecords = require('./selectClaudeDeferredToolRecords');

const DEFAULT_KEEP_RECENT_TOKENS = 20_000;

function unavailable(message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = 'session_tail_unavailable';
  return error;
}

function parseRows(file, fsImpl) {
  let content;
  try {
    content = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    throw unavailable(`session file could not be read: ${file}`, error);
  }
  const rows = [];
  for (const [index, line] of content.split('\n').entries()) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch (error) {
      throw unavailable(`session file has an invalid JSON line: ${index + 1}`, error);
    }
  }
  return rows;
}

function jsonLength(value) {
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}

function contentLength(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return content === undefined || content === null ? 0 : jsonLength(content);
  return content.reduce((total, block) => {
    if (typeof block === 'string') return total + block.length;
    if (!block || typeof block !== 'object') return total;
    if (typeof block.text === 'string') return total + block.text.length;
    if (typeof block.thinking === 'string') return total + block.thinking.length;
    if (block.type === 'image') return total + 4_800;
    if (typeof block.content === 'string' || Array.isArray(block.content)) {
      return total + contentLength(block.content);
    }
    if (block.type === 'toolCall' || block.type === 'tool_use') {
      return total + (typeof block.name === 'string' ? block.name.length : 0)
        + jsonLength(block.arguments ?? block.input ?? {});
    }
    return total;
  }, 0);
}

function estimateClaudeMessageTokens(message) {
  if (!message || typeof message !== 'object') return 0;
  return Math.ceil(contentLength(message.content) / 4);
}

function estimateEntryTokens(item) {
  return estimateClaudeMessageTokens(item.message);
}

function isClaudeMessage(row) {
  return row && (row.type === 'user' || row.type === 'assistant')
    && row.isCompactSummary !== true
    && row.message && row.message.role === row.type;
}

function isClaudeToolResult(row) {
  return row.type === 'user' && Array.isArray(row.message?.content)
    && row.message.content.some(block => block && block.type === 'tool_result');
}

function sourceId(row, runner) {
  return runner === 'pi' ? row.id : row.uuid;
}

function retainedSourceStart(sourceEntries, firstId, runner) {
  let sourceStart = sourceEntries.findIndex(row => sourceId(row, runner) === firstId);
  if (sourceStart < 0) throw unavailable(`${runner} retained message is missing from source path`);
  return sourceStart;
}

function validateClaudeSourceEntry(row) {
  if (isClaudeMessage(row) || row.isCompactSummary === true
      || row.type === 'attachment' || isClaudeIgnorableSystem(row)) return;
  throw unavailable(`Claude active chain has unsupported row type: ${row.type}`);
}

function selectClaudeTail(entries, sourceEntries = entries) {
  if (entries.length === 0) {
    return { entries: [], estimatedTokens: 0, sourceEntries: [], deferredToolRecords: [] };
  }

  const candidates = [];
  for (let index = 0; index < entries.length; index += 1) {
    const row = entries[index];
    const valid = (row.type === 'user' && !isClaudeToolResult(row)) || (
      row.type === 'assistant'
      && row.message.id !== undefined
      && (index === 0 || entries[index - 1].message?.id !== row.message.id)
    );
    if (valid) candidates.push(index);
  }

  if (candidates.length === 0) {
    throw unavailable('claude session tail has no legal message start');
  }

  let totalTokens = entries.reduce((total, row) => total + estimateEntryTokens(row), 0);
  let cut = candidates[0];
  if (totalTokens > DEFAULT_KEEP_RECENT_TOKENS) {
    let threshold = entries.length - 1;
    let accumulated = 0;
    for (; threshold >= 0; threshold -= 1) {
      accumulated += estimateEntryTokens(entries[threshold]);
      if (accumulated >= DEFAULT_KEEP_RECENT_TOKENS) break;
    }
    if (threshold < 0) threshold = 0;

    cut = [...candidates].reverse().find(index => index <= threshold) ?? candidates[0];
  }
  const retained = entries.slice(cut);
  totalTokens = retained.reduce((total, row) => total + estimateEntryTokens(row), 0);
  const firstRetainedId = retained[0]?.uuid;
  const sourceStart = retainedSourceStart(sourceEntries, firstRetainedId, 'claude');
  const sourceSuffix = sourceEntries.slice(sourceStart);
  const retainedSourceEntries = sourceSuffix;
  for (const row of retainedSourceEntries) validateClaudeSourceEntry(row);
  return {
    entries: retained,
    estimatedTokens: totalTokens,
    sourceEntries: retainedSourceEntries,
    deferredToolRecords: selectClaudeDeferredToolRecords(retained, sourceEntries),
  };
}

function loadPiModule(packageDirectory) {
  if (typeof packageDirectory !== 'string' || !packageDirectory) {
    throw unavailable('Pi package directory is unavailable');
  }
  try {
    const modulePath = path.join(packageDirectory, 'dist', 'index.js');
    const pi = require(modulePath);
    for (const name of ['SessionManager', 'findCutPoint', 'estimateTokens']) {
      if (typeof pi[name] !== 'function' && name === 'SessionManager') {
        throw new Error(`Pi package does not export ${name}`);
      }
      if (name !== 'SessionManager' && typeof pi[name] !== 'function') {
        throw new Error(`Pi package does not export ${name}`);
      }
    }
    return pi;
  } catch (error) {
    if (error.code === 'session_tail_unavailable') throw error;
    throw unavailable(`Pi package could not be loaded: ${error.message}`, error);
  }
}

// pi 开窗时按会话里的 system 行恢复工具清单；抄过去的只是增减的差量，带上它新会话就补不回自带工具
function carriedPiEntry(entry) {
  return entry.type !== 'compaction' && !(entry.type === 'message' && entry.message?.role === 'system');
}

function validatePiRows(rows) {
  if (!rows[0] || rows[0].type !== 'session' || typeof rows[0].id !== 'string') {
    throw unavailable('Pi session header is invalid');
  }
  const ids = new Set();
  for (const row of rows.slice(1)) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id) {
      throw unavailable('Pi session entry is invalid');
    }
    if (ids.has(row.id)) throw unavailable(`Pi session entry id is duplicated: ${row.id}`);
    ids.add(row.id);
  }
}

function readPiSessionTail(file, { fsImpl = fs, piPackageDirectory, afterEntryId } = {}) {
  if (afterEntryId !== undefined && (typeof afterEntryId !== 'string' || !afterEntryId)) {
    throw new TypeError('afterEntryId must be a non-empty string');
  }
  const rows = parseRows(file, fsImpl);
  validatePiRows(rows);
  const pi = loadPiModule(piPackageDirectory);
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-tail-'));
  const copiedFile = path.join(temporaryRoot, 'session.jsonl');
  try {
    fs.copyFileSync(file, copiedFile);
    const session = pi.SessionManager.open(copiedFile, path.join(temporaryRoot, 'sessions'));
    const projection = session.buildSessionProjection();
    const projectedEntries = projection.entries;
    const sourceEntries = projectedEntries.map(entry => entry.sourceEntry);
    const activePath = session.getBranch();
    if (afterEntryId !== undefined) {
      const boundaryIndex = activePath.findIndex(entry => entry.id === afterEntryId);
      if (boundaryIndex < 0) throw unavailable('Pi tail boundary is not on the active path');
      const retained = activePath.slice(boundaryIndex + 1).filter(carriedPiEntry);
      const retainedIds = new Set();
      for (const entry of retained) {
        if (!entry || typeof entry.id !== 'string' || !entry.id || retainedIds.has(entry.id)) {
          throw unavailable('Pi retained entry id is invalid');
        }
        retainedIds.add(entry.id);
      }
      const estimatedTokens = projectedEntries.reduce((total, entry) => (
        retainedIds.has(entry.sourceEntry.id)
          ? total + entry.messages.reduce((sum, message) => sum + pi.estimateTokens(message), 0)
          : total
      ), 0);
      return { entries: retained, estimatedTokens, sourceEntries: retained };
    }
    if (sourceEntries.length === 0) return { entries: [], estimatedTokens: 0, sourceEntries: [] };

    const startIndex = sourceEntries[0]?.type === 'compaction' ? 1 : 0;
    const cutPoint = pi.findCutPoint(sourceEntries, startIndex, sourceEntries.length,
      DEFAULT_KEEP_RECENT_TOKENS);
    if (!Number.isInteger(cutPoint?.firstKeptEntryIndex)
        || cutPoint.firstKeptEntryIndex < startIndex
        || cutPoint.firstKeptEntryIndex > sourceEntries.length) {
      throw unavailable('Pi native cut point is invalid');
    }

    const firstKeptEntry = sourceEntries[cutPoint.firstKeptEntryIndex];
    const activeStartIndex = firstKeptEntry
      ? activePath.findIndex(entry => entry.id === firstKeptEntry.id)
      : activePath.length;
    if (activeStartIndex < 0) {
      throw unavailable('Pi native cut point is not on the active path');
    }
    const retainedProjection = projectedEntries.slice(cutPoint.firstKeptEntryIndex)
      .filter(entry => carriedPiEntry(entry.sourceEntry));
    if (!retainedProjection.some(entry => entry.messages.length > 0)) {
      return { entries: [], estimatedTokens: 0, sourceEntries: [] };
    }
    const retained = activePath.slice(activeStartIndex).filter(carriedPiEntry);
    const retainedIds = new Set();
    for (const entry of retained) {
      if (!entry || typeof entry.id !== 'string' || !entry.id || retainedIds.has(entry.id)) {
        throw unavailable('Pi retained entry id is invalid');
      }
      retainedIds.add(entry.id);
    }
    const estimatedTokens = retainedProjection.reduce((total, entry) => total
      + entry.messages.reduce((sum, message) => sum + pi.estimateTokens(message), 0), 0);
    return { entries: retained, estimatedTokens, sourceEntries: retained };
  } catch (error) {
    if (error.code === 'session_tail_unavailable') throw error;
    throw unavailable(`Pi native session projection failed: ${error.message}`, error);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function isClaudeBoundary(row) {
  return row && row.type === 'system' && row.subtype === 'compact_boundary';
}

// Claude Code's system rows are transcript notices (stop hooks, API retries,
// compaction boundaries, subtypes newer releases add), never conversation, so
// every subtype is skipped instead of allow-listing the ones seen so far.
function isClaudeIgnorableSystem(row) {
  return row && row.type === 'system';
}

function claudeRowsByUuid(rows) {
  const byUuid = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || row.uuid === undefined) continue;
    if (typeof row.uuid !== 'string' || !row.uuid || byUuid.has(row.uuid)) {
      throw unavailable('Claude session entry uuid is invalid');
    }
    byUuid.set(row.uuid, row);
  }
  return byUuid;
}

function claudeEndpoint(rows, byUuid) {
  const lastPrompt = [...rows].reverse().find(row => row && row.type === 'last-prompt');
  if (lastPrompt) {
    if (typeof lastPrompt.leafUuid !== 'string') {
      throw unavailable('Claude last-prompt leafUuid is missing');
    }
    const leaf = byUuid.get(lastPrompt.leafUuid);
    if (!leaf) throw unavailable(`Claude last-prompt leaf is missing: ${lastPrompt.leafUuid}`);
    const last = [...rows].reverse().find(row => isClaudeMessage(row)
      && row.isSidechain !== true
      && typeof row.uuid === 'string');
    if (last) {
      const seen = new Set();
      let current = last;
      while (current && typeof current.uuid === 'string' && !seen.has(current.uuid)) {
        if (current.uuid === leaf.uuid) return last;
        seen.add(current.uuid);
        current = typeof current.parentUuid === 'string'
          ? byUuid.get(current.parentUuid)
          : null;
      }
      // Parallel tool results hang off their own call rows, not the main chain, and
      // Claude Code can name one of them as the leaf while the later results continue it.
      if (isClaudeToolResult(leaf) && seen.has(leaf.parentUuid)) return last;
    }
    return leaf;
  }
  const last = rows.at(-1)?.uuid
    ? rows.at(-1)
    : [...rows].reverse().find(row => row && typeof row.uuid === 'string');
  if (!last || typeof last.uuid !== 'string') {
    throw unavailable('Claude session has no resumable endpoint');
  }
  return last;
}

function claudeActiveBranch(rows, byUuid, endpoint) {
  const path = [];
  const seen = new Set();
  let current = endpoint;
  while (current) {
    if (typeof current.uuid !== 'string' || seen.has(current.uuid)) {
      throw unavailable('Claude active message chain loops');
    }
    if (current.isSidechain === true) throw unavailable('Claude active chain is a sidechain');
    seen.add(current.uuid);
    path.push(current);
    if (current.parentUuid === null) break;
    if (typeof current.parentUuid !== 'string') {
      throw unavailable('Claude active message parent is invalid');
    }
    current = byUuid.get(current.parentUuid);
    if (!current) throw unavailable('Claude active message chain is broken');
  }
  return path.reverse();
}

function claudePreservedRows(rows, boundaryIndex, byUuid) {
  const boundary = rows[boundaryIndex];
  const metadata = boundary.compactMetadata;
  if (!metadata || typeof metadata !== 'object') return [];

  const preserved = metadata.preservedMessages?.uuids;
  if (Array.isArray(preserved)) {
    return preserved.map(uuid => {
      if (typeof uuid !== 'string') throw unavailable('Claude preserved message id is invalid');
      const row = byUuid.get(uuid);
      if (!row || rows.indexOf(row) >= boundaryIndex) {
        throw unavailable(`Claude preserved message is missing: ${uuid}`);
      }
      return row;
    });
  }

  const segment = metadata.preservedSegment;
  if (!segment || typeof segment !== 'object') return [];
  const tailUuid = segment.tailUuid;
  const headUuid = segment.headUuid;
  if (typeof tailUuid !== 'string' || typeof headUuid !== 'string') {
    throw unavailable('Claude preserved segment is missing head or tail');
  }
  const selected = [];
  const seen = new Set();
  let current = byUuid.get(tailUuid);
  while (current) {
    if (seen.has(current.uuid)) throw unavailable('Claude preserved message chain loops');
    if (rows.indexOf(current) >= boundaryIndex) {
      throw unavailable('Claude preserved message is not before boundary');
    }
    seen.add(current.uuid);
    selected.push(current);
    if (current.uuid === headUuid) return selected.reverse();
    if (current.parentUuid === null) break;
    current = byUuid.get(current.parentUuid);
    if (!current) throw unavailable('Claude preserved message chain is broken');
  }
  throw unavailable('Claude preserved message chain does not reach head');
}

function claudeToolUseIds(rows) {
  const ids = [];
  for (const row of rows) {
    if (!isClaudeMessage(row) || row.type !== 'assistant' || !Array.isArray(row.message.content)) continue;
    for (const block of row.message.content) {
      if (block && block.type === 'tool_use' && typeof block.id === 'string') ids.push(block.id);
    }
  }
  return ids;
}

function claudeToolResultIds(row) {
  if (!isClaudeToolResult(row)) return [];
  return row.message.content
    .filter(candidate => candidate && candidate.type === 'tool_result')
    .map(candidate => candidate.tool_use_id)
    .filter(toolId => typeof toolId === 'string');
}

function claudeRecoverParallelResults(rows, visibleRows, endpointIndex) {
  const sourceRows = rows.slice(0, endpointIndex + 1);
  const sourceIndexes = new Map(sourceRows.map((row, index) => [row, index]));
  const existing = new Set(visibleRows);
  const output = [];
  const emittedMessageIds = new Set();
  let index = 0;
  while (index < visibleRows.length) {
    const row = visibleRows[index];
    if (!isClaudeMessage(row) || row.type !== 'assistant' || row.message.id === undefined) {
      if (!output.includes(row)) output.push(row);
      index += 1;
      continue;
    }

    const messageId = row.message.id;
    if (emittedMessageIds.has(messageId)) {
      index += 1;
      continue;
    }
    emittedMessageIds.add(messageId);
    const group = sourceRows.filter(candidate => isClaudeMessage(candidate)
      && candidate.type === 'assistant'
      && candidate.message.id === messageId);
    while (index < visibleRows.length) {
      const candidate = visibleRows[index];
      if (!isClaudeMessage(candidate) || candidate.type !== 'assistant'
          || candidate.message.id !== messageId) break;
      index += 1;
    }
    output.push(...group);
    const toolIds = claudeToolUseIds(group);
    if (!toolIds.length) continue;
    const results = sourceRows.filter(candidate => claudeToolResultIds(candidate)
      .some(toolId => toolIds.includes(toolId)))
      .sort((left, right) => sourceIndexes.get(left) - sourceIndexes.get(right));
    for (const result of results) {
      if (!existing.has(result) || !output.includes(result)) output.push(result);
    }
    for (const toolId of toolIds) {
      if (!results.some(result => claudeToolResultIds(result).includes(toolId))) {
        throw unavailable(`Claude tool result is missing: ${toolId}`);
      }
    }
  }
  return output;
}

function claudeVisibleRows(rows) {
  const byUuid = claudeRowsByUuid(rows);
  const endpoint = claudeEndpoint(rows, byUuid);
  const endpointIndex = rows.indexOf(endpoint);
  const activeBranch = claudeActiveBranch(rows, byUuid, endpoint);
  const boundaryPosition = activeBranch.findLastIndex(isClaudeBoundary);
  const boundaryIndex = boundaryPosition < 0
    ? -1
    : rows.indexOf(activeBranch[boundaryPosition]);
  const afterBoundary = boundaryPosition < 0
    ? activeBranch
    : activeBranch.slice(boundaryPosition + 1);
  const preserved = boundaryPosition < 0
    ? []
    : claudePreservedRows(rows, boundaryIndex, byUuid);
  const messages = [...preserved, ...afterBoundary]
    .filter(isClaudeMessage);
  return {
    entries: claudeRecoverParallelResults(rows, messages, endpointIndex),
    sourceEntries: [...preserved, ...afterBoundary],
    activeBranch,
  };
}

function selectClaudeAfter(rows, visible, afterEntryId) {
  const boundaryIndex = visible.activeBranch.findIndex(row => row.uuid === afterEntryId);
  const visibleIndex = visible.sourceEntries.findIndex(row => row.uuid === afterEntryId);
  const compacted = boundaryIndex >= 0
    ? visible.activeBranch.slice(boundaryIndex + 1).some(isClaudeBoundary)
    : visibleIndex >= 0 && visible.activeBranch.some(isClaudeBoundary);
  if (compacted) {
    throw unavailable('Claude session compacted after the tail boundary');
  }
  if (boundaryIndex < 0) throw unavailable('Claude tail boundary is not on the active path');
  const sourceBoundary = rows.findIndex(row => row.uuid === afterEntryId);
  if (sourceBoundary < 0) throw unavailable('Claude tail boundary is missing from source rows');
  const entries = visible.entries.filter(row => rows.indexOf(row) > sourceBoundary);
  for (const row of entries) validateClaudeSourceEntry(row);
  const sourceEntries = visible.activeBranch.slice(boundaryIndex + 1);
  return {
    entries,
    estimatedTokens: entries.reduce((total, row) => total + estimateEntryTokens(row), 0),
    sourceEntries,
    deferredToolRecords: selectClaudeDeferredToolRecords(entries, rows.slice(sourceBoundary + 1)),
  };
}

function readSessionTail(file, runner, options = {}) {
  if (typeof file !== 'string' || !file) throw new TypeError('file must be a non-empty string');
  if (runner !== 'pi' && runner !== 'claude') throw new TypeError('runner must be "pi" or "claude"');
  const { fsImpl = fs } = options;
  if (runner === 'pi') return readPiSessionTail(file, options);
  if (options.afterEntryId !== undefined
      && (typeof options.afterEntryId !== 'string' || !options.afterEntryId)) {
    throw new TypeError('afterEntryId must be a non-empty string');
  }
  const rows = parseRows(file, fsImpl);
  const visible = claudeVisibleRows(rows);
  if (options.afterEntryId !== undefined) {
    return selectClaudeAfter(rows, visible, options.afterEntryId);
  }
  const entries = visible.entries;
  const seenIds = new Set();
  for (const row of entries) {
    const id = sourceId(row, runner);
    if (typeof id !== 'string' || !id || seenIds.has(id)) {
      throw unavailable(`${runner} retained message id is invalid`);
    }
    seenIds.add(id);
  }
  return selectClaudeTail(entries, visible.sourceEntries || entries);
}

readSessionTail.KEEP_RECENT_TOKENS = DEFAULT_KEEP_RECENT_TOKENS;
module.exports = readSessionTail;
