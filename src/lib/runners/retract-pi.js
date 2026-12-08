'use strict';

const PiHandoffForkSource = require('../pi-handoff-fork-source');

function read(content) {
  const rows = PiHandoffForkSource.parseRows(content);
  if (rows[0]?.row?.type !== 'session' || typeof rows[0].row.id !== 'string'
      || content.subarray(rows.at(-1)?.end || 0).toString('utf8').trim()) {
    throw new Error('unrecognized pi session');
  }
  const ids = new Set();
  for (const { row } of rows.slice(1)) {
    if (typeof row.id !== 'string' || !row.id || ids.has(row.id)
        || (row.parentId != null && !ids.has(row.parentId))) {
      throw new Error('unrecognized pi session chain');
    }
    ids.add(row.id);
  }
  return rows;
}

function capture(content) {
  const rows = read(content);
  const active = PiHandoffForkSource.activePath(rows);
  const leaf = active.at(-1);
  if (leaf && (typeof leaf.row.id !== 'string' || !leaf.row.id)) {
    throw new Error('unrecognized pi session boundary');
  }
  return { sessionId: rows[0].row.id, entryId: leaf?.row.id || null };
}

function locator(content) {
  const rows = read(content);
  const sessionId = rows[0].row.id;
  const active = PiHandoffForkSource.activePath(rows);
  const entries = new Map();
  let compaction = -1;
  active.forEach((item, at) => {
    if (!entries.has(item.row.id)) entries.set(item.row.id, at);
    if (item.row.type === 'compaction') compaction = at;
  });
  return marker => {
    if (sessionId !== marker.sessionId) throw new Error('pi session changed');
    const index = marker.entryId === null ? -1 : (entries.get(marker.entryId) ?? -1);
    if (marker.entryId !== null && index < 0) throw new Error('pi boundary missing');
    if (compaction > index) throw new Error('pi session compacted');
    return index < 0 ? rows[0].end : active[index].end;
  };
}

function locate(content, marker) {
  return locator(content)(marker);
}

module.exports = { capture, locate, locator };
