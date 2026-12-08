'use strict';

const HomeConnection = require('./HomeConnection');
const MessagePairIndex = require('./MessagePairIndex');
const { pairKey, MATCH_LIMIT } = require('./home-dm-matches');
const ConversationRepository = require('./ConversationRepository');
const MovedHistory = require('./MovedConversationHistory');
const { encoded, nativeAnchor, sourceAnchor, validSourceCursor } = require('./home-dm-history-cursor');
const { REQUEST_BYTES } = require('./dm-attachments');
const { compare, localRead, localEdge, createHomeDmRows, originalId } = require('./home-dm-history-rows');

function validPage(page, direction) {
  return page && !Array.isArray(page) && Array.isArray(page.messages)
    && Object.hasOwn(page, direction.more) && HomeConnection.validHistoryBefore(page[direction.more])
    && (page[direction.more] === null || page.messages.length > 0)
    && page.messages.every(row => row && Number.isSafeInteger(row.id) && row.id > 0
      && typeof row.ts === 'string' && Number.isFinite(Date.parse(row.ts))
      && typeof row.content === 'string' && ['user', 'assistant', 'system'].includes(row.role)
      && (row.metadata === null || typeof row.metadata === 'string')
      && (!Object.hasOwn(row, 'sourceId') || row.sourceId === null
        || Number.isSafeInteger(row.sourceId) && row.sourceId > 0)
      && (!Object.hasOwn(row, 'pairGeneration') || row.pairGeneration === null
        || Number.isSafeInteger(row.pairGeneration) && row.pairGeneration > 0));
}

async function requestHomePage(homeBridge, target, query) {
  let watermark = null;
  const home = await homeBridge.requestData('get', `/api/agent/${encodeURIComponent(target)}/history?${query}`,
    undefined, undefined, { onOpen: headers => {
      const value = headers[MessagePairIndex.HEADER];
      if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)))
        watermark = Number(value);
    } });
  if (watermark !== null && (!Array.isArray(home?.messages)
    || !home.messages.every(row => row && Object.hasOwn(row, 'pairGeneration')))) throw new Error('invalid_home_history');
  return { home, watermark };
}

async function matchingPairs(homeBridge, target, keys, at) {
  const matched = new Set();
  for (let start = 0; start < keys.length; start += MATCH_LIMIT) {
    const batch = keys.slice(start, start + MATCH_LIMIT);
    const endpoint = `/api/agent/${encodeURIComponent(target)}/history/matches` + (at === null ? '' : `?at=${at}`);
    const found = await homeBridge.requestData('post', endpoint, batch);
    if (!Array.isArray(found) || found.length !== batch.length || found.some(value => typeof value !== 'boolean'))
      throw new Error('invalid_home_pairs');
    batch.forEach((key, index) => { if (found[index]) matched.add(key); });
  }
  return matched;
}

async function importedRows(homeBridge, target, identities) {
  const matched = new Set();
  let start = 0, capable = null;
  while (start < identities.length) {
    const body = { homeIdentityId: target, rows: [] };
    let bytes = Buffer.byteLength(JSON.stringify(body));
    while (start < identities.length && body.rows.length < ConversationRepository.MOVE_LIMIT) {
      const item = identities[start], size = Buffer.byteLength(JSON.stringify(item)) + (body.rows.length ? 1 : 0);
      if (bytes + size > REQUEST_BYTES) break;
      body.rows.push(item); bytes += size; start += 1;
    }
    if (!body.rows.length) throw new Error('archive_move_row_too_large');
    const found = await homeBridge.requestData('post', '/api/archive-move/matches', body, undefined,
      { onOpen: headers => { capable = headers[MovedHistory.SOURCE_HEADER] === MovedHistory.SOURCE_VERSION; } });
    if (!Array.isArray(found) || found.length !== body.rows.length || found.some(value => typeof value !== 'boolean'))
      throw new Error('invalid_home_imports');
    body.rows.forEach((item, index) => { if (found[index]) matched.add(item.messageId); });
  }
  return { matched, capable };
}

async function readRemotePage(initial, anchor, scope, direction, read) {
  let state = initial, home = { messages: [], [direction.more]: null }, pending = [], watermark = null;
  if (state === null) return { home, pending, state, watermark };
  while (true) {
    ({ home, watermark } = await read(state));
    pending = home.messages;
    if (anchor) {
      pending = pending.filter(row => direction.sign * compare({ row, home: true }, anchor) > 0);
      if (state.b !== null) {
        const skipped = direction.far(home.messages.filter(row => direction.sign * compare({ row, home: true }, anchor) <= 0));
        state = { b: state.b, s: skipped ? { id: skipped.id, ts: skipped.ts } : null };
      }
    } else if (state.s && !scope) {
      const at = pending.findIndex(row => row.id === state.s.id);
      if (at < 0) throw Object.assign(new Error('invalid_before'), { code: 'invalid_before' });
      pending = direction.forward ? pending.slice(at + 1) : pending.slice(0, at);
    }
    if (scope) state = { b: state.b, s: null };
    if (pending.length || home[direction.more] === null || !anchor) return { home, pending, state, watermark };
    state = { b: home[direction.more], s: null };
  }
}

async function readHomePage(homeBridge, target, initial, anchor, limit, scope, direction) {
  return readRemotePage(initial, anchor, scope, direction, async state => {
    const query = new URLSearchParams({ limit: String(Math.min(limit, direction.forward ? 100 : 200)) });
    if (scope) {
      const point = state.s || (state.b === null ? null : nativeAnchor(state.b, scope.c));
      if (state.b !== null && !point)
        throw Object.assign(new Error('invalid_before'), { code: 'invalid_before' });
      query.set(direction.field, encoded({ ...scope, q: 'native', n: null, b: point }));
    } else if (state.b !== null) query.set(direction.field, state.b);
    const result = await requestHomePage(homeBridge, target, query);
    if (!validPage(result.home, direction)) throw new Error('invalid_home_history');
    return result;
  });
}

async function consistentHomePage(homeBridge, target, snapshot, progress, read) {
  const keys = [...new Set(snapshot.rows.map(pairKey).filter(Boolean))];
  const matches = () => Promise.all([matchingPairs(homeBridge, target, keys, progress.p ?? null),
    importedRows(homeBridge, target, snapshot.identities)]);
  let prior = await matches();
  for (let remaining = keys.length + snapshot.identities.length + 1; remaining > 0; remaining--) {
    const view = await read(prior[1].capable);
    if (progress.p === undefined && view.watermark !== null) progress.p = view.watermark;
    const confirmed = await matches();
    if (confirmed[0].size === prior[0].size && [...confirmed[0]].every(key => prior[0].has(key))
      && confirmed[1].matched.size === prior[1].matched.size
      && [...confirmed[1].matched].every(key => prior[1].matched.has(key))) {
      const capable = view.home.messages.length
        ? view.home.messages.every(row => Object.hasOwn(row, 'sourceId')) : confirmed[1].capable;
      return { ...view, elsewhere: confirmed[0], imported: confirmed[1].matched, capable };
    }
    prior = confirmed;
  }
  throw new Error('invalid_home_history');
}

function sourceScope(homeBridge, id, target, edge, progress, direction) {
  const homeId = direction.forward && !edge?.homeId ? Number.MAX_SAFE_INTEGER : edge?.homeId ?? 0;
  const value = { v: 4, c: `dm-${target}`, d: homeBridge.rosterDevice(), w: id, q: 'source',
    b: edge?.id ? sourceAnchor(edge.ts, edge.id, homeId) : null, x: progress.x, n: progress.n,
    ...(progress.p === undefined ? {} : { r: direction.field }) };
  if (!validSourceCursor(value, `dm-${target}`, value.d) || !HomeConnection.validHistoryBefore(encoded(value)))
    throw new Error('invalid_source_scope');
  return value;
}

function createHomeDmSources({ db, manager, homeBridge, historyPager, say }) {
  const rows = createHomeDmRows({ db });

  async function sourcePage(id, target, edge, progress, capable, limit, direction) {
    if (capable === false) return null;
    const scope = sourceScope(homeBridge, id, target, edge, progress, direction);
    try {
      const query = new URLSearchParams({ limit: String(Math.min(limit, direction.forward ? 100 : 200)),
        [direction.field]: encoded(scope) });
      const { home, watermark } = await requestHomePage(homeBridge, target, query);
      if (progress.p === undefined && watermark !== null) progress.p = watermark;
      if (!validPage(home, direction) || !home.messages.every(row => Number.isSafeInteger(row.sourceId) && row.sourceId > 0))
        throw new Error('invalid_home_history');
      return home;
    } catch (error) {
      if (progress.p !== undefined || capable === true || error.statusCode !== 400 || error.upstreamError !== 'invalid_before') throw error;
      say('warn', '家还不支持原话来源分页，这次沿用旧版翻页规则；家更新后会重新识别', { agent: id });
      return null;
    }
  }

  function open({ id, target, channel }) {
    const slice = (edge, limit, direction) => historyPager.slice({ channel, sessionId: null,
      edge: edge?.id ? edge : null, limit, forward: direction.forward });
    const version = () => localRead(() => MovedHistory.version(db, channel));
    function snapshot(edge, limit, direction) {
      const messages = direction.chronological(slice(edge, limit, direction));
      const identities = MovedHistory.originals(db, manager.get(id), messages.map(row => row.id))
        .map(entry => ({ messageId: entry.messageId, projection: ConversationRepository.projection(entry) }));
      return { rows: messages, identities, version: version(),
        more: (point, order) => localRead(() => slice(point, 1, order).length > 0) };
    }
    function start(entry, progress, direction) {
      const scope = sourceScope(homeBridge, id, target, localEdge(entry), progress, direction);
      const point = { ts: entry.row.ts, id: entry.home && !entry.original ? entry.row.id : 0 };
      return { b: encoded({ ...scope, q: 'native', n: null, b: point }), s: null };
    }
    return { binding: null, version, start, key: pairKey, originId: originalId,
      snapshot: (edge, limit, direction) => localRead(() => snapshot(edge, limit, direction)),
      scope: (edge, progress, direction) => sourceScope(homeBridge, id, target, edge, progress, direction),
      originals: (edge, progress, capable, limit, direction) => sourcePage(id, target, edge, progress, capable, limit, direction),
      native: (state, anchor, limit, scope, direction) => readHomePage(homeBridge, target, state, anchor, limit, scope, direction),
      view: (state, anchor, limit, snapshot, scope, progress, direction) =>
        consistentHomePage(homeBridge, target, snapshot, progress, capable => readHomePage(homeBridge, target,
          state, anchor, limit, capable === false && progress.p === undefined ? null : scope, direction)),
      nativeCursor: row => historyPager.cursorFor(row, `dm-${target}`),
      localKeys: keys => rows.localKeys(keys, channel),
      project: entries => rows.project(entries, channel, target),
    };
  }

  return { open };
}

module.exports = { validPage, requestHomePage, matchingPairs, importedRows, readHomePage, readRemotePage, consistentHomePage, sourceScope, createHomeDmSources };
