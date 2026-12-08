'use strict';

const { pageLimit, encodeCursor, decodeCursor } = require('./list-page');

const MAX_IDS = 200;

function badRequest(error) {
  return { error: { code: 'bad_request', error } };
}

// Express parses the query with qs: one value is a string, 2–20 repeats are an
// array, more than 20 become an object keyed '0'..'n-1'.
function repeated(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return null;
  const keys = Object.keys(value);
  return keys.every((key, at) => key === String(at)) ? keys.map((key) => value[key]) : null;
}

function sideRead(query) {
  if (query.ids !== undefined) {
    const ids = String(query.ids).split(',').filter(Boolean);
    return ids.length > 0 && ids.length <= MAX_IDS ? { ids } : badRequest(`ids 要 1～${MAX_IDS} 个窗口 id，用逗号隔开`);
  }
  if (query.thread !== undefined) {
    const threads = repeated(query.thread);
    return threads && threads.length <= MAX_IDS && threads.every((name) => typeof name === 'string' && name)
      ? { threads } : badRequest(`thread 要 1～${MAX_IDS} 个线名，一个线名一个 thread=`);
  }
  if (query.collected === undefined) return null;
  if (query.collected !== '1' || typeof query.workspace !== 'string' || !query.workspace) {
    return badRequest('按页读收起的副窗要带 collected=1 和 workspace');
  }
  const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor);
  if (query.cursor !== undefined && cursor === null) return { error: { code: 'invalid_cursor' } };
  return { workspace: query.workspace, cursor, limit: pageLimit(query.limit) };
}

function pickSides(roster, { ids, threads }, shown) {
  if (ids) {
    const wanted = new Set(ids);
    return roster.filter((agent) => wanted.has(agent.id) && shown(agent));
  }
  const wanted = new Set(threads);
  return roster.filter((agent) => shown(agent) && (wanted.has(agent.side.parentThread) || wanted.has(agent.side.branch)));
}

function collectedRows(roster, workspace, shown) {
  return roster.map((agent, pos) => ({ agent, pos }))
    .filter(({ agent }) => agent?.workspace === workspace && agent.side?.collected === true && shown(agent))
    .map((row) => ({ ...row, at: Number.isSafeInteger(row.agent.side.collectedAt) ? row.agent.side.collectedAt : -1 }));
}

function validCursor(cursor, workspace) {
  return cursor?.v === 1 && cursor.workspace === workspace && typeof cursor.id === 'string'
    && Number.isSafeInteger(cursor.at) && Number.isSafeInteger(cursor.pos);
}

function collectedPage(roster, workspace, { cursor, limit }, shown) {
  if (cursor !== null && !validCursor(cursor, workspace)) {
    throw Object.assign(new Error('invalid cursor'), { code: 'invalid_cursor' });
  }
  const rows = collectedRows(roster, workspace, shown);
  const cut = cursor && (rows.find((row) => row.agent.id === cursor.id && row.at === cursor.at) || cursor);
  const rest = rows.filter((row) => !cut || row.at < cut.at || (row.at === cut.at && row.pos < cut.pos))
    .sort((a, b) => b.at - a.at || b.pos - a.pos);
  const page = rest.slice(0, limit);
  const last = page.at(-1);
  return {
    agents: page.map((row) => row.agent),
    nextCursor: rest.length > limit ? encodeCursor({ v: 1, workspace, id: last.agent.id, at: last.at, pos: last.pos }) : null,
  };
}

function collectedCount(roster, workspace, shown) {
  return collectedRows(roster, workspace, shown).length;
}

function latestCollectedAt(roster) {
  return roster.reduce((max, agent) => (
    Number.isSafeInteger(agent?.side?.collectedAt) ? Math.max(max, agent.side.collectedAt) : max
  ), -Infinity);
}

// A page cursor keeps the time of its last window even after that window
// leaves the roster, so a new collect time must beat every time this process
// has seen, not just the ones still in the roster.
function collectedClock(roster) {
  let latest = latestCollectedAt(roster);
  const see = (current) => { latest = Math.max(latest, latestCollectedAt(current)); };
  return {
    see,
    stamp(current, at) {
      see(current);
      latest = Math.max(at, latest + 1);
      return latest;
    },
  };
}

module.exports = { sideRead, pickSides, collectedPage, collectedCount, collectedClock, MAX_IDS };
