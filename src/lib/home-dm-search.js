'use strict';

const { decodeCursor } = require('./list-page');
const { cursorEdge } = require('./message-search-query');
const { decode } = require('./home-dm-history-cursor');
const { createHistoryPager } = require('./message-history');
const { createHomeDmHistoryReader } = require('./home-dm-history-reader');
const { createHomeDmHistoryAnchor } = require('./home-dm-history-anchor');
const { createHomeDmSearchSources } = require('./home-dm-search-sources');
const { createSay } = require('./logbook');

function invalid() {
  throw Object.assign(new TypeError('invalid_before'), { code: 'invalid_before' });
}

async function windowBoundary({ db, manager, homeBridge, query, id, target }) {
  if (query.before === undefined) return null;
  const validOpaque = raw => raw === null || typeof raw === 'string' && decodeCursor(raw) !== null;
  const before = decode(query.before, query.channel, validOpaque, target, query.q);
  if (!before || before.v !== 5 || before.r !== 'before') invalid();
  const anchors = createHomeDmHistoryAnchor({ db, manager, homeBridge, historyPager: createHistoryPager({ db }) });
  await anchors.validate(query.channel, target, before, 'invalid_before');
  return before;
}

function globalBoundary(query) {
  if (query.before === undefined) return null;
  const edge = cursorEdge(query.before, query);
  return { v: 3, h: null, l: { c: null, ...edge } };
}

function createHomeDmSearch({ store, manager, homeBridge, logbook }) {
  return async query => {
    const id = query.channel?.startsWith('dm-') ? query.channel.slice(3) : null;
    const target = id ? manager.get(id)?.homeIdentity?.id : null;
    if (homeBridge?.config?.kind !== 'mousecrew' || query.channel !== null && !target) return store.search.search(query);
    if (query.channel === null && !manager.list().some(window => window.homeIdentity?.id)) return store.search.search(query);
    const say = createSay({ logbook, kind: 'home-search' });
    try {
      const before = target ? await windowBoundary({ db: store.db, manager, homeBridge, query, id, target }) : globalBoundary(query);
      const sources = createHomeDmSearchSources({ db: store.db, manager, homeBridge, search: store.search, query, say });
      const reader = createHomeDmHistoryReader({ sources });
      const page = await reader.page(id, target, query.channel, before, 20, false);
      const positions = [...page.positions].reverse();
      const hits = [...page.messages].reverse().map((hit, index) => ({ ...hit, cursor: target ? positions[index] : hit.cursor }));
      const more = page.continuation !== null, indexing = sources.indexing();
      return { hits, more, total: query.before !== undefined || more || indexing ? null : hits.length, indexing };
    } catch (error) {
      if (error.code === 'invalid_before') throw error;
      if (query.before !== undefined && error.statusCode === 400 && error.upstreamError === 'invalid_before') invalid();
      say('warn', '连家的窗口暂时不能完整搜索', { agent: id });
      throw Object.assign(new Error('search_unavailable'), { code: 'search_unavailable' });
    }
  };
}

module.exports = { createHomeDmSearch };
