'use strict';

const MovedHistory = require('./MovedConversationHistory');
const ConversationRepository = require('./ConversationRepository');
const { pairKey } = require('./home-dm-matches');
const { compare, localRead, homeMessageId, createHomeDmRows } = require('./home-dm-history-rows');
const { sourceScope, consistentHomePage, matchingPairs, importedRows } = require('./home-dm-history-sources');
const { createHomeSearchPages } = require('./home-dm-search-pages');
const { getHomeDelivered } = require('./HomeDelivered');

function createHomeDmSearchSources({ db, manager, homeBridge, search, query, say }) {
  const rows = createHomeDmRows({ db });
  const delivery = query.channel === null ? getHomeDelivered(homeBridge) : null;
  const delivered = delivery?.scope();
  let localIndexing = false, remote = null;
  function projections(window, messages) {
    return localRead(() => MovedHistory.originals(db, window, messages.map(row => row.id)))
      .map(entry => ({ messageId: entry.messageId, projection: ConversationRepository.projection(entry) }));
  }

  function localSource(channel, window) {
    let first = true;
    const version = () => localRead(() => MovedHistory.version(db, channel));
    async function snapshot(edge, limit) {
      const at = version(), usePublic = first && channel === null && query.before !== undefined;
      const result = await search.candidates({ q: query.q, channel, limit: limit + 1,
        ...(channel === null && delivered ? { delivered } : {}),
        ...(usePublic ? { before: query.before } : { edge: edge?.id ? { id: edge.id, ts: edge.ts } : null }) });
      first = false;
      localIndexing ||= result.indexing;
      const full = result.rows.map((row, index) => ({ ...row, pairKey: pairKey(row), archiveId: MovedHistory.originalId(row), hit: result.hits[index] }));
      const messages = full.slice(0, limit).reverse();
      return { rows: messages, identities: window ? projections(window, messages) : [], version: at,
        more: point => full.some(row => !point?.id || compare({ row }, { row: point }) < 0) || result.more };
    }
    return { version, snapshot, binding: query.q,
      key: row => row.pairKey, originId: row => row.archiveId };
  }

  async function globalView(snapshot) {
    const groups = new Map(), imported = new Set();
    for (const row of snapshot.rows) {
      if (!row.channel.startsWith('dm-')) continue;
      const window = manager.get(row.channel.slice(3));
      if (!window?.homeIdentity?.id) continue;
      if (!groups.has(window.id)) groups.set(window.id, { window, messages: [] });
      groups.get(window.id).messages.push(row);
    }
    await Promise.all([...groups.values()].map(async ({ window, messages }) => {
      try {
        const target = window.homeIdentity.id, channel = `dm-${window.id}`;
        const state = delivered ? delivery.index.inspect(delivered.home, target, channel,
          messages.map(row => ({ id: row.id, key: pairKey(row) }))) : null;
        for (const id of state?.known || []) imported.add(id);
        const unknownIds = state?.unknown || (delivery ? delivery.index.legacy(messages.map(row => row.id)) : null);
        const unknown = unknownIds ? messages.filter(row => unknownIds.has(row.id)) : messages;
        if (!unknown.length) return;
        const keys = [...new Set(unknown.map(pairKey).filter(Boolean))];
        const source = delivered ? delivery.requestsFor(delivered.home) : homeBridge;
        const [paired, moved] = await Promise.all([matchingPairs(source, target, keys, null),
          importedRows(source, target, projections(window, unknown))]);
        if (delivered) {
          if (delivery.current() !== delivered.home) return;
          delivery.confirm(delivered.home, target, channel, paired, unknown.filter(row => moved.matched.has(row.id)));
        }
        for (const row of unknown) if (paired.has(pairKey(row)) || moved.matched.has(row.id)) imported.add(row.id);
      } catch {
        say('warn', '暂时不能确认搜索副本，当前页保留本机命中；下次查询重新确认', { agent: window.id });
      }
    }));
    return { home: { messages: [], older: null }, pending: [], state: null, elsewhere: new Set(), imported, capable: false };
  }

  function open({ id, target, channel }) {
    const local = localSource(channel, id ? manager.get(id) : null);
    if (channel === null) return { ...local, originals: async () => null,
      view: (_state, _anchor, _limit, snapshot) => globalView(snapshot),
      project: entries => entries.map(entry => entry.row.hit) };
    remote = createHomeSearchPages({ homeBridge, target, q: query.q });
    return { ...local,
      scope: (edge, progress, direction) => sourceScope(homeBridge, id, target, edge, progress, direction),
      originals: (edge, progress, _capable, _limit, direction) => remote.original(sourceScope(homeBridge, id, target, edge, progress, direction)),
      native: (state, anchor, _limit, scope, direction) => remote.native(state, anchor, scope, direction),
      view: (state, anchor, _limit, snapshot, scope, progress, direction) => consistentHomePage(homeBridge, target,
        snapshot, progress, () => remote.native(state, anchor, scope, direction)),
      nativeCursor: row => remote.cursor(row), localKeys: keys => rows.localKeys(keys, channel),
      project: entries => entries.map(entry => ({ ...entry.row.hit,
        id: entry.home ? homeMessageId(target, entry.row.id) : entry.row.id,
        windowId: id, windowName: manager.get(id)?.displayName ?? null })),
    };
  }

  return { open, indexing: () => localIndexing || !!remote?.indexing() };
}

module.exports = { createHomeDmSearchSources };
