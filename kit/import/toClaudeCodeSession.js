const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const claudeProjectDirectory = require('./claudeProjectDirectory');

module.exports = function toClaudeCodeSession(messages, {
  cwd, claudeHome, summary, keepFromIndex, tokensBefore, sessionTail,
}) {
  for (const [name, value] of Object.entries({ cwd, claudeHome })) {
    if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} must be a non-empty string`);
  }
  if (!Array.isArray(messages)) throw new TypeError('messages must be an array');
  const hasSummary = summary !== undefined;
  const hasKeepFromIndex = keepFromIndex !== undefined;
  if (hasSummary !== hasKeepFromIndex) {
    throw new TypeError('summary and keepFromIndex must be provided together');
  }

  const resolvedCwd = path.resolve(cwd);
  const projectDirectory = claudeProjectDirectory(resolvedCwd);
  const sessionId = crypto.randomUUID();
  const rows = [];
  let parentUuid = null;
  const now = new Date().toISOString();

  const hasSessionTail = sessionTail !== undefined;
  if (hasSessionTail && (!sessionTail || !Array.isArray(sessionTail.entries))) {
    throw new TypeError('sessionTail must contain entries');
  }
  if (hasSessionTail && !hasSummary) {
    throw new TypeError('sessionTail requires summary and keepFromIndex');
  }
  if (hasSummary && typeof summary !== 'string') {
    throw new TypeError('summary must be a string');
  }
  if (tokensBefore !== undefined && (!Number.isFinite(tokensBefore) || tokensBefore < 0)) {
    throw new TypeError('tokensBefore must be a non-negative number');
  }
  if (hasSummary && (!Number.isInteger(keepFromIndex) || keepFromIndex < 0 || keepFromIndex > messages.length)) {
    throw new TypeError('keepFromIndex must identify a message boundary');
  }
  if (hasSummary && hasSessionTail) {
    const retained = sessionTail.entries;
    const deferredToolRecords = sessionTail.deferredToolRecords ?? [];
    if (!Array.isArray(deferredToolRecords)) {
      throw new TypeError('sessionTail deferredToolRecords must be an array');
    }
    const retainedIds = new Set();
    let parentUuid = null;
    for (const item of retained) {
      if (!item || !['user', 'assistant'].includes(item.type)
          || !item.message || typeof item.uuid !== 'string' || retainedIds.has(item.uuid)) {
        throw new TypeError('sessionTail contains an invalid Claude entry');
      }
      retainedIds.add(item.uuid);
      rows.push({ ...item, parentUuid, sessionId, cwd: resolvedCwd });
      parentUuid = item.uuid;
    }
    const boundaryUuid = crypto.randomUUID();
    const summaryUuid = crypto.randomUUID();
    const retainedTokens = Number.isFinite(sessionTail.estimatedTokens)
      ? sessionTail.estimatedTokens
      : 0;
    const preTokens = Number.isFinite(tokensBefore) ? tokensBefore : retainedTokens;
    const postTokens = Math.ceil(Buffer.byteLength(summary, 'utf8') / 4) + retainedTokens;
    const boundary = {
      type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted',
      uuid: boundaryUuid, parentUuid: null, logicalParentUuid: parentUuid,
      sessionId, timestamp: now, isMeta: false, level: 'info', userType: 'external',
      entrypoint: 'cli', cwd: resolvedCwd, version: '2.1.280',
      compactMetadata: {
        trigger: 'manual', preTokens, postTokens, durationMs: 0,
        cumulativeDroppedTokens: Math.max(0, preTokens - postTokens),
        ...(retained.length ? {
          preservedSegment: {
            headUuid: retained[0].uuid, anchorUuid: summaryUuid, tailUuid: parentUuid,
          },
          preservedMessages: {
            anchorUuid: summaryUuid,
            uuids: retained.map(item => item.uuid),
            allUuids: retained.map(item => item.uuid),
          },
        } : {}),
      },
    };
    rows.push(boundary);
    rows.push({
      type: 'user', uuid: summaryUuid, parentUuid: boundaryUuid, sessionId,
      timestamp: now, userType: 'external', entrypoint: 'cli', cwd: resolvedCwd,
      version: '2.1.280', message: { role: 'user', content: summary },
      isCompactSummary: true, isVisibleInTranscriptOnly: true,
    });
    let attachmentParentUuid = summaryUuid;
    for (const item of deferredToolRecords) {
      if (!item || item.type !== 'attachment'
          || item.attachment?.type !== 'deferred_tools_record'
          || !Array.isArray(item.attachment.entries)
          || typeof item.uuid !== 'string' || retainedIds.has(item.uuid)) {
        throw new TypeError('sessionTail contains an invalid Claude deferred tool record');
      }
      retainedIds.add(item.uuid);
      rows.push({
        ...item,
        parentUuid: attachmentParentUuid,
        sessionId,
        cwd: resolvedCwd,
      });
      attachmentParentUuid = item.uuid;
    }
  } else if (hasSummary) {
    const retained = messages.slice(keepFromIndex);
    const boundaryUuid = crypto.randomUUID();
    const summaryUuid = crypto.randomUUID();
    const timestamp = retained.length
      ? new Date(Date.parse(retained[0].timestamp) - 1000).toISOString()
      : messages.at(-1)?.timestamp ?? now;
    const preTokens = messages.reduce((total, message) => total + message.estimatedTokens, 0);
    const postTokens = Math.ceil(Buffer.byteLength(summary, 'utf8') / 3)
      + retained.reduce((total, message) => total + message.estimatedTokens, 0);
    rows.push({
      type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted',
      uuid: boundaryUuid, parentUuid: null, logicalParentUuid: null, sessionId,
      timestamp, isMeta: false, level: 'info',
      compactMetadata: {
        trigger: 'manual', preTokens, postTokens, durationMs: 0,
        cumulativeDroppedTokens: Math.max(0, preTokens - postTokens),
      },
    });
    rows.push({
      type: 'user', uuid: summaryUuid, parentUuid: boundaryUuid, sessionId, timestamp,
      message: { role: 'user', content: summary },
      isCompactSummary: true, isVisibleInTranscriptOnly: true,
    });
    parentUuid = summaryUuid;
  }

  for (const item of messages.slice(hasSummary ? keepFromIndex : 0)) {
    const uuid = crypto.randomUUID();
    const message = item.role === 'user'
      ? { role: 'user', content: item.text }
      : {
        id: `msg_${crypto.randomUUID().replaceAll('-', '')}`,
        type: 'message', role: 'assistant', model: 'imported',
        content: [{ type: 'text', text: item.text }], stop_reason: 'end_turn',
        usage: {
          input_tokens: 0, output_tokens: 0,
          cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
        },
      };
    rows.push({
      parentUuid, isSidechain: false, type: item.role, uuid,
      timestamp: item.timestamp, userType: 'external', entrypoint: 'cli',
      cwd: resolvedCwd, sessionId, version: '2.1.280', message,
    });
    parentUuid = uuid;
  }

  const target = path.resolve(claudeHome, 'projects', projectDirectory, `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, { flag: 'wx' });
  return { sessionId, path: target };
};
