const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function toPiSession(messages, {
  sessionDir, cwd, provider, model, summary, keepFromIndex, tokensBefore, sessionTail,
}) {
  for (const [name, value] of Object.entries({ sessionDir, cwd, provider, model })) {
    if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} must be a non-empty string`);
  }
  if (!Array.isArray(messages)) throw new TypeError('messages must be an array');

  const hasSummary = summary !== undefined;
  const hasKeepFromIndex = keepFromIndex !== undefined;
  if (hasSummary !== hasKeepFromIndex) {
    throw new TypeError('summary and keepFromIndex must be provided together');
  }
  if (hasSummary) {
    if (typeof summary !== 'string') throw new TypeError('summary must be a string');
    if (!Number.isInteger(keepFromIndex) || keepFromIndex < 0 || keepFromIndex > messages.length) {
      throw new TypeError('keepFromIndex must identify a message boundary');
    }
    if (tokensBefore !== undefined && (!Number.isFinite(tokensBefore) || tokensBefore < 0)) {
      throw new TypeError('tokensBefore must be a non-negative number');
    }
  }

  const now = new Date().toISOString();
  const sessionId = crypto.randomUUID();
  const rows = [{
    type: 'session', version: 3, id: sessionId,
    timestamp: messages[0]?.timestamp ?? now, cwd: path.resolve(cwd),
  }];
  let parentId = null;
  const messageIds = new Set();
  const nextEntryId = () => {
    let id;
    do {
      id = crypto.randomBytes(4).toString('hex');
    } while (messageIds.has(id));
    messageIds.add(id);
    return id;
  };
  const hasSessionTail = sessionTail !== undefined;
  if (hasSessionTail && (!sessionTail || !Array.isArray(sessionTail.entries))) {
    throw new TypeError('sessionTail must contain entries');
  }
  if (hasSessionTail && !hasSummary) {
    throw new TypeError('sessionTail requires summary and keepFromIndex');
  }
  const retained = hasSessionTail ? sessionTail.sourceEntries ?? sessionTail.entries : [];
  const retainedIds = new Set();
  for (const item of retained) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id
        || retainedIds.has(item.id)) {
      throw new TypeError('sessionTail contains an invalid Pi entry');
    }
    retainedIds.add(item.id);
    messageIds.add(item.id);
  }
  if (hasSummary && hasSessionTail) {
    let parentId = null;
    for (const item of retained) {
      rows.push({ ...item, parentId });
      parentId = item.id;
    }
    const id = nextEntryId();
    rows.push({
      type: 'compaction', id, parentId, timestamp: now,
      summary, firstKeptEntryId: parentId ? rows[1].id : id,
      tokensBefore: tokensBefore ?? sessionTail.estimatedTokens ?? 0,
    });
  }
  for (const item of hasSessionTail ? [] : messages.slice(hasSummary ? keepFromIndex : 0)) {
    const id = nextEntryId();
    const time = Date.parse(item.timestamp);
    const message = item.role === 'user'
      ? { role: 'user', content: item.text, timestamp: time }
      : {
        role: 'assistant', content: [{ type: 'text', text: item.text }],
        api: 'anthropic-messages', provider, model,
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop', timestamp: time,
      };
    rows.push({ type: 'message', id, parentId, timestamp: item.timestamp, message });
    parentId = id;
  }
  if (hasSummary && !hasSessionTail) {
    const id = nextEntryId();
    rows.push({
      type: 'compaction', id, parentId, timestamp: now,
      summary, firstKeptEntryId: parentId ? rows[1].id : id,
      tokensBefore: tokensBefore ?? messages.reduce(
        (total, message) => total + message.estimatedTokens,
        0,
      ),
    });
  }

  const target = path.resolve(sessionDir, `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, { flag: 'wx' });
  return { sessionId, path: target };
};
