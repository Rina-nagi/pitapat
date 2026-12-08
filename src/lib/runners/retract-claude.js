'use strict';

function read(content) {
  const rows = [];
  let start = 0;
  while (start < content.length) {
    const newline = content.indexOf(10, start);
    const end = newline < 0 ? content.length : newline + 1;
    const text = content.subarray(start, end).toString('utf8').trim();
    if (text) {
      let row;
      try { row = JSON.parse(text); } catch { throw new Error('unrecognized claude session'); }
      if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.type !== 'string') {
        throw new Error('unrecognized claude session');
      }
      rows.push({ row, end });
    }
    start = end;
  }
  return rows;
}

function capture(content) {
  const rows = read(content);
  const compact = rows.findLastIndex(item => item.row.type === 'system' && item.row.subtype === 'compact_boundary');
  const index = rows.findLastIndex(item => item.row.type === 'assistant' || item.row.isCompactSummary === true);
  if (compact >= 0 && index <= compact) throw new Error('claude compaction has no boundary');
  if (index < 0) return { uuid: null };
  const uuid = rows[index].row.uuid;
  if (typeof uuid !== 'string' || !uuid) throw new Error('unrecognized claude session boundary');
  return { uuid };
}

function locator(content) {
  const rows = read(content);
  const boundaries = new Map();
  let compact = -1;
  rows.forEach((item, at) => {
    if (item.row.type === 'system' && item.row.subtype === 'compact_boundary') compact = at;
    const seen = boundaries.get(item.row.uuid);
    if (seen) seen.count += 1;
    else boundaries.set(item.row.uuid, { at, count: 1 });
  });
  return marker => {
    const match = marker.uuid === null ? null : boundaries.get(marker.uuid);
    if (marker.uuid !== null && (!match || match.count !== 1)) throw new Error('claude boundary missing');
    const index = match ? match.at : -1;
    if (compact > index) throw new Error('claude session compacted');
    return index < 0 ? 0 : rows[index].end;
  };
}

function locate(content, marker) {
  return locator(content)(marker);
}

module.exports = { capture, locate, locator };
