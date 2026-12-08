'use strict';

const { decodeCursor } = require('./list-page');
const { cursorEdge, cursorFor, sourceCursor, sourceQuery } = require('./message-search-query');
const { decodePairKey } = require('./home-dm-matches');
const { readRemotePage } = require('./home-dm-history-sources');

const positive = value => Number.isSafeInteger(value) && value > 0;
const nullableId = value => value === null || positive(value);
const invalid = () => { throw new Error('invalid_home_search'); };

function rootEdge(raw, query, device) {
  return decodeCursor(raw)?.v === 2 ? sourceQuery({ ...query, before: raw }, device).source.b : cursorEdge(raw, query);
}

function validReference(ref, hit, watermark) {
  if (!ref || Object.keys(ref).sort().join(',') !== 'archiveId,id,key,pairGeneration,sourceId'
    || ref.id !== hit.id || !nullableId(ref.sourceId) || !nullableId(ref.archiveId)
    || !nullableId(ref.pairGeneration) || ref.pairGeneration > watermark) return false;
  if (ref.key === null) return ref.pairGeneration === null;
  return ref.pairGeneration !== null && decodePairKey(ref.key)?.role === hit.role;
}

function rowsFor(page, query, device, target) {
  if (!page || !Array.isArray(page.hits) || page.hits.length > 20 || typeof page.more !== 'boolean'
    || page.more && !page.hits.length || typeof page.indexing !== 'boolean'
    || page.total !== null && (!Number.isSafeInteger(page.total) || page.total < 0)
    || !Number.isSafeInteger(page.watermark) || page.watermark < 0
    || !Array.isArray(page.references) || page.references.length !== page.hits.length) invalid();
  return page.hits.map((hit, index) => {
    const ref = page.references[index];
    if (!hit || !positive(hit.id) || hit.kind !== 'window' || hit.windowId !== target
      || !['user', 'assistant'].includes(hit.role) || typeof hit.ts !== 'string' || !Number.isFinite(Date.parse(hit.ts))
      || typeof hit.snippet !== 'string' || !Array.isArray(hit.marks) || !validReference(ref, hit, page.watermark)) invalid();
    let point;
    try { point = rootEdge(hit.cursor, query, device); } catch { invalid(); }
    if (!point || (Object.hasOwn(point, 'homeId') ? point.homeId : point.id) !== hit.id || point.ts !== hit.ts) invalid();
    return { id: hit.id, ts: hit.ts, role: hit.role, sourceId: ref.sourceId, pairKey: ref.key,
      archiveId: ref.archiveId, pairGeneration: ref.pairGeneration, hit };
  }).reverse();
}

function createHomeSearchPages({ homeBridge, target, q }) {
  const query = { q, channel: `dm-${target}` }, device = homeBridge.rosterDevice();
  let indexing = false;
  async function request(before) {
    const params = new URLSearchParams({ q, window: target });
    if (before !== null) params.set('before', before);
    const page = await homeBridge.requestData('get', `/api/messages/search?${params}`);
    const messages = rowsFor(page, query, device, target);
    indexing ||= page.indexing;
    return { home: { messages, older: page.more ? page.hits.at(-1).cursor : null }, watermark: page.watermark };
  }
  function native(state, anchor, scope, direction) {
    return readRemotePage(state, anchor, scope, direction, frame => {
      let before = frame.b;
      if (scope) {
        const point = frame.s || (before === null ? null : rootEdge(before, query, device));
        before = sourceCursor(query, { ...scope, q: 'native', n: null, b: point });
      }
      return request(before);
    });
  }
  return { native, original: async scope => (await request(sourceCursor(query, scope))).home,
    cursor: row => cursorFor(row, query), indexing: () => indexing };
}

module.exports = { createHomeSearchPages };
