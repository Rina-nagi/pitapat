import React, { useCallback, useEffect, useRef, useState } from 'react';
import PageEnd from '../PageEnd.jsx';
import { usePagedSelection } from '../pagedSelection.js';
import { useBoardReader } from './board-read-store.js';

const rowsOf = page => page.rows;
const keyOf = row => row.id;

function lowestId(rows) {
  let low = null;
  for (const row of rows) if (row.id != null && (low === null || row.id < low)) low = row.id;
  return low;
}

function highestId(rows) {
  let high = null;
  for (const row of rows) if (row.id != null && (high === null || row.id > high)) high = row.id;
  return high;
}

const identified = rows => rows.filter(row => row.id != null);

function merged(...groups) {
  const seen = new Set(), rows = [];
  for (const group of groups) for (const row of group) {
    if (row.id == null) { rows.push(row); continue; }
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    rows.push(row);
  }
  return rows.every(row => row.id != null) ? rows.sort((a, b) => a.id - b.id) : rows;
}

export default function ThreadLog({ readPage, view, latest = [], cursor = null, renderEntry, errorText,
  moreText = '更早的日志', loadingText = '正在读更早的日志…' }) {
  const [openedFor, setOpenedFor] = useState(null);
  const opened = openedFor === view;
  const [shown, setShown] = useState({ view: null, rows: [], high: null });
  const [seam, setSeam] = useState(null);
  const [retry, setRetry] = useState(0);
  const startCursor = useRef(cursor);
  useEffect(() => { startCursor.current = cursor; }, [cursor]);
  const [fill, fillReader] = useBoardReader(null, [view]);

  const pageRead = useCallback((pageCursor, signal) => readPage(pageCursor ?? startCursor.current, signal),
    [readPage, startCursor]);
  const paged = usePagedSelection(pageRead, rowsOf, keyOf, opened);

  const shownRows = shown.view === view ? shown.rows : [];
  const rows = merged(shownRows, paged.data?.rows ?? [], fill?.rows ?? [], latest);
  const shownHigh = shown.view === view ? shown.high : null;
  const latestLow = lowestId(latest);

  useEffect(() => {
    const base = shown.view === view ? shown : { view, rows: [], high: null };
    const grown = merged(base.rows, identified(paged.data?.rows ?? []), identified(fill?.rows ?? []), identified(latest));
    const high = highestId(grown);
    if (shown.view !== view || grown.length !== base.rows.length || high !== base.high) {
      setShown({ view, rows: grown, high });
    }
  }, [view, latest, paged.data, fill, shown]);

  useEffect(() => {
    if (!opened || cursor == null || latestLow == null || shownHigh == null) return;
    if (latestLow <= shownHigh) return;
    setSeam(current => {
      const held = current?.view === view ? current : null;
      const mark = held ? Math.min(held.mark, shownHigh) : shownHigh;
      if (held && held.from === cursor && held.mark === mark) return held;
      return { view, from: cursor, mark };
    });
  }, [opened, cursor, latestLow, shownHigh, view]);

  useEffect(() => {
    if (!seam || seam.view !== view) return;
    fillReader.current.read(async ({ signal, readStep, commit, snapshot }) => {
      const found = new Map((snapshot()?.rows ?? []).map(row => [row.id, row]));
      try {
        let at = seam.from;
        while (at) {
          const page = await readStep(() => readPage(at, signal));
          const lines = (Array.isArray(page?.rows) ? page.rows : []).filter(row => row.id != null);
          for (const row of lines) found.set(row.id, row);
          const low = lowestId(lines);
          at = low != null && low <= seam.mark ? null : page?.nextCursor ?? null;
        }
      } catch (error) {
        commit({ rows: [...found.values()], error });
        return;
      }
      setSeam(current => (current === seam ? null : current));
      commit({ rows: [...found.values()], error: null });
    }, { replace: true });
  }, [seam, view, readPage, fillReader, retry]);

  const nextCursor = opened ? paged.data?.page.nextCursor : cursor;
  const pagedError = opened ? paged.error : null;
  const seamError = fill?.error ?? null;
  const shownError = pagedError ?? seamError;
  const line = shownError || (opened && paged.loading) || nextCursor != null || (!opened && cursor != null);
  const onMore = pagedError ? paged.more
    : seamError ? () => setRetry(count => count + 1)
      : opened ? paged.more
        : () => setOpenedFor(view);
  return <>
    {line && <PageEnd
      enabled={false}
      nextCursor={seamError ? null : nextCursor}
      loading={opened && paged.loading}
      error={shownError}
      errorText={errorText}
      onMore={onMore}
      className="thread-log-more"
      loadingText={loadingText}
      moreText={moreText}
      endText={null}
    />}
    {rows.map((entry, index) => renderEntry(entry, index))}
  </>;
}