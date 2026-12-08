'use strict';

const archiveMessage = require('../../kit/core/conversationArchive/ArchiveMessage');
const estimateMessageTokens = require('../../kit/import/estimateMessageTokens');

async function* history(readPage, window, signal) {
  let before = null;
  do {
    signal?.throwIfAborted();
    const page = await readPage(window, before, signal);
    if (!page || !Array.isArray(page.messages) || !Object.hasOwn(page, 'older')
        || page.older !== null && page.messages.length === 0
        || !(page.older === null || typeof page.older === 'string' && page.older && page.older !== before)
        || page.messages.some(row => !Number.isSafeInteger(row?.id) || row.id <= 0
          || typeof row.ts !== 'string' || !Number.isFinite(Date.parse(row.ts))
          || !['user', 'assistant', 'system'].includes(row.role) || typeof row.content !== 'string'
          || !(row.metadata === null || typeof row.metadata === 'string'))) throw new Error('invalid_home_history');
    for (const row of [...page.messages].reverse()) yield row;
    before = page.older;
  } while (before !== null);
}

async function currentId(readPage, window, boundary, signal) {
  if (Number.isSafeInteger(boundary) && boundary > 0) return boundary;
  if (!boundary?.homeDmId) throw new Error('home_message_boundary_missing');
  for await (const row of history(readPage, window, signal)) {
    if (row.role !== 'user') continue;
    let metadata;
    try { metadata = JSON.parse(row.metadata); } catch { continue; }
    if (metadata?.dmId === boundary.homeDmId) return row.id;
  }
  throw new Error('home_message_boundary_missing');
}

async function readHomeOriginals({ readPage, config, windows, handoff, boundary, contextWindow, signal }) {
  const messageId = boundary === null ? Infinity : await currentId(readPage, config, boundary, signal);
  const streams = await Promise.all(windows.map(async window => {
    const iterator = history(readPage, window, signal);
    return { window, iterator, head: await iterator.next() };
  }));
  const entries = [];
  let tokens = handoff ? estimateMessageTokens(handoff.text) : 0;
  while (true) {
    signal?.throwIfAborted();
    const newest = streams.filter(stream => !stream.head.done).sort((a, b) =>
      Date.parse(b.head.value.ts) - Date.parse(a.head.value.ts) || b.head.value.id - a.head.value.id)[0];
    if (!newest) return { entries, truncated: false };
    const row = newest.head.value;
    const entry = archiveMessage(row, newest.window).entry;
    if (handoff && handoff.sinceId === undefined && Date.parse(row.ts) <= handoff.mtimeMs) return { entries, truncated: false };
    if (entry && !(row.role === 'user' && row.id >= messageId)) {
      entries.push(entry);
      tokens += estimateMessageTokens(entry.content);
      if (tokens > contextWindow * 0.8) return { entries, truncated: true };
    }
    newest.head = await newest.iterator.next();
  }
}

module.exports = readHomeOriginals;
module.exports.history = history;
