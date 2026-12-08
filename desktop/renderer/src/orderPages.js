import { useEffect, useMemo, useState } from 'react';
import { createConversationSelectionReader } from './conversationSelectionReader.js';
import { usePagedSelection } from './pagedSelection.js';

const PAGE = 50;

function listPath({ q, status, cursor }) {
  const query = [`limit=${PAGE}`, q && `q=${encodeURIComponent(q)}`, status && status !== 'All' && `status=${encodeURIComponent(status)}`,
    cursor && `cursor=${encodeURIComponent(cursor)}`].filter(Boolean).join('&');
  return `/api/orders?${query}`;
}

export function orderPageReader(api, filters) {
  return (cursor, signal) => api(listPath({ ...filters, cursor }), { signal }).then((payload) => ({
    rows: Array.isArray(payload?.orders) ? payload.orders : [],
    nextCursor: payload?.nextCursor ?? null,
  }));
}

const rowsOfPage = page => page.rows, orderRowKey = row => row.id;

export function useOrderPages(api, { enabled, q, status }) {
  const readPage = useMemo(() => orderPageReader(api, { q, status }), [api, q, status]);
  return usePagedSelection(readPage, rowsOfPage, orderRowKey, enabled);
}

export function useOrderStates(api, enabled) {
  const [states, setStates] = useState([]);
  const reader = useMemo(() => (enabled
    ? createConversationSelectionReader('states', signal => api('/api/orders/meta/states', { signal }))
    : null), [api, enabled]);
  useEffect(() => {
    if (!reader) return undefined;
    void reader.start(({ data }) => { if (Array.isArray(data?.states)) setStates(data.states); });
    return reader.dispose;
  }, [reader]);
  return states;
}

function detailPath(id, { full = false, cursor = null, kind = 'logs' }) {
  const query = [full && 'full=1', cursor && `${kind === 'logs' ? 'logs_cursor' : 'timeline_cursor'}=${encodeURIComponent(cursor)}`]
    .filter(Boolean).join('&');
  return `/api/orders/${encodeURIComponent(id)}${query ? `?${query}` : ''}`;
}

export function orderLogReader(api, id) {
  return (cursor, signal) => api(detailPath(id, { cursor }), { signal }).then((detail) => ({
    rows: Array.isArray(detail?.logs) ? detail.logs : [],
    nextCursor: detail?.logs_cursor ?? null,
  }));
}

export function orderTimelineReader(api, id, firstPage) {
  const ends = new Map();
  return (cursor, signal) => {
    const first = firstPage?.() ?? null;
    if (cursor && first && first.cursor === cursor && !ends.has(cursor)) ends.set(cursor, Math.max(0, first.count - first.length));
    return api(detailPath(id, { full: true, cursor, kind: 'timeline' }), { signal }).then((detail) => {
      const rows = Array.isArray(detail?.timeline) ? detail.timeline : [];
      const bottom = cursor ? ends.get(cursor) ?? null : detail?.timeline_count ?? rows.length;
      if (bottom == null) return { rows, nextCursor: null };
      const next = detail?.timeline_cursor ?? null;
      if (next) ends.set(next, bottom - rows.length);
      return {
        rows: rows.map((row, index) => ({ ...row, id: bottom - rows.length + index })),
        nextCursor: next,
      };
    });
  };
}

export function indexedTimeline(detail) {
  const rows = Array.isArray(detail?.timeline) ? detail.timeline : [];
  const bottom = typeof detail?.timeline_count === 'number' ? detail.timeline_count : rows.length;
  return rows.map((row, index) => ({ ...row, id: bottom - rows.length + index }));
}

const newer = (a, b) => (a.created_at === b.created_at ? a.id > b.id : a.created_at > b.created_at);
const filtersTo = (status, row) => !status || status === 'All' || row.status === status;
const eventIsNewer = (page, event) => Boolean(event) && String(event.updated_at ?? '') >= String(page.updated_at ?? '');

export function mergeOrderRows(rows, latest, { q, status, ready }) {
  if (!ready) return [];
  const known = new Set(rows.map((row) => row.id));
  const live = rows.flatMap((row) => {
    const event = latest?.[row.id];
    const next = eventIsNewer(row, event) ? event : row;
    return filtersTo(status, next) ? [next] : [];
  });
  const head = live[0];
  const injected = q ? [] : Object.values(latest || {})
    .filter((row) => row && !known.has(row.id) && filtersTo(status, row))
    .filter((row) => !head || newer(row, head))
    .sort((a, b) => (newer(a, b) ? -1 : 1));
  return [...injected, ...live];
}
