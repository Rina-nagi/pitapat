'use strict';

const { projectHomeAttachments } = require('./home-dm-attachments');
const { pairKey, createPairIndex } = require('./home-dm-matches');
const { originalId } = require('./MovedConversationHistory');

function localRead(read) {
  try { return read(); }
  catch { throw Object.assign(new Error('local_history_unavailable'), { code: 'local_history_unavailable' }); }
}

function compare(left, right) {
  const a = left.original ? { ...left.row, id: left.row.sourceId } : left.row;
  const b = right.original ? { ...right.row, id: right.row.sourceId } : right.row;
  if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
  const homeA = !!left.home && !left.original, homeB = !!right.home && !right.original;
  if (homeA !== homeB) return homeA ? 1 : -1;
  return a.id - b.id || (left.original ? left.row.id : 0) - (right.original ? right.row.id : 0);
}

function entryAnchor(entry) {
  return { h: !!entry.home, id: entry.row.id, ts: entry.row.ts, o: entry.original ? entry.row.sourceId : null,
    g: entry.home ? entry.row.pairGeneration ?? null : null };
}

function entryAt(anchor) {
  return { row: { id: anchor.id, ts: anchor.ts, sourceId: anchor.o }, home: anchor.h, original: anchor.o !== null };
}

function localEdge(entry) {
  return { ts: entry.row.ts, id: entry.home && !entry.original ? Number.MAX_SAFE_INTEGER
    : entry.original ? entry.row.sourceId : entry.row.id, homeId: entry.original ? entry.row.id : 0 };
}

function homeMessageId(target, id) {
  return `home:${target}:${id}`;
}

function createHomeDmRows({ db }) {
  const pairs = createPairIndex(db);

  function projectHomeRow(row, target, turns) {
    let metadata = row.metadata;
    const matched = turns.get(pairKey(row));
    if (matched) {
      const local = JSON.parse(matched);
      if (local.turn) metadata = JSON.stringify({ ...JSON.parse(metadata), turn: local.turn });
    }
    return { ...row, id: homeMessageId(target, row.id), metadata: projectHomeAttachments(metadata, target) };
  }

  function project(entries, channel, target) {
    const keys = [...new Set(entries.filter(entry => entry.home && entry.row.role === 'assistant')
      .map(entry => pairKey(entry.row)).filter(Boolean))];
    const turns = keys.length ? localRead(() => pairs.latest(channel, keys)) : new Map();
    return entries.map(entry => entry.home ? projectHomeRow(entry.row, target, turns) : entry.row);
  }

  function localKeys(keys, channel) {
    const found = localRead(() => pairs.matches(channel, keys, null));
    return new Set(keys.filter((_key, index) => found[index]));
  }

  return { project, localKeys };
}

module.exports = { localRead, originalId, compare, entryAnchor, entryAt, localEdge, homeMessageId, createHomeDmRows };
