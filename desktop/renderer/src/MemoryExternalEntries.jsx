import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import PageEnd from './PageEnd.jsx';
import MemoryEntryCard from './MemoryEntryCard.jsx';
import { memoryDate } from './memoryEntryPresentation.js';
import { externalError } from './memoryExternalApi.js';
import { usePagedSelection } from './pagedSelection.js';
import { createExternalEntriesSource } from './memoryExternalReader.js';

const rowsOfPage = page => page.entries;
const entryKey = entry => entry.id;

export default function MemoryExternalEntries({ client, route, summary }) {
  const [generation, setGeneration] = useState(0);
  const source = useMemo(() => createExternalEntriesSource(client, route), [client, route, generation]);
  const read = useCallback((cursor, signal) => source.read(cursor, signal), [source]);
  const pages = usePagedSelection(read, rowsOfPage, entryKey);
  const page = pages.data?.page ?? null;
  const entries = pages.data?.rows ?? [];
  const [expanded, setExpanded] = useState(null), [history, setHistory] = useState([]);
  const entriesById = useMemo(() => new Map(entries.map(entry => [entry.id, entry])), [entries]);
  const pendingFocus = useRef(null), activeCard = useRef(null);
  const open = id => { pendingFocus.current = id; setExpanded(id); };
  const restart = pages.error?.code === 'snapshot_changed';
  useEffect(() => {
    if (restart) setGeneration(value => value + 1);
  }, [restart]);
  useLayoutEffect(() => {
    if (pendingFocus.current === null || pendingFocus.current !== expanded) return;
    pendingFocus.current = null;
    activeCard.current?.querySelector('button')?.focus();
  }, [expanded, history]);

  const notices = <>
    {summary.stale && <div className="memory-external-notice"><strong>条目很久没更新</strong><p>上次更新：{memoryDate(summary.updatedAt)}。下面还是那一份；想看最新的，请小机更新条目后再刷新。</p></div>}
    {page && <p className="memory-help">最后更新：{memoryDate(page.updatedAt)} · 只读，要改请回原来的库。</p>}
    {page && page.skipped > 0 && <div className="memory-external-notice"><strong>有 {page.skipped} 行条目没读懂，已跳过。</strong><p>其他条目照常显示。要修请让小机检查外部库导出的条目。</p></div>}
    {page && page.truncated && <p className="memory-external-notice">条目太多，只显示了前面一部分。</p>}
  </>;
  if (!page && pages.error && !restart) return <div>{notices}<ErrorState>{externalError(pages.error)}</ErrorState><div className="memory-actions"><Button onClick={pages.more}>再读一次</Button></div></div>;
  if (!page) return <div>{notices}<LoadingState>正在读取记忆条目…</LoadingState></div>;
  return <>
    {notices}
    {entries.length ? <div className="memory-entry-list">{entries.map(entry => <div key={entry.id} ref={expanded === entry.id ? activeCard : null}>
      <MemoryEntryCard entry={entry} expanded={expanded === entry.id} entriesById={entriesById}
        onToggle={() => { setHistory([]); setExpanded(expanded === entry.id ? null : entry.id); }}
        onOpenLink={id => { setHistory(current => [...current, entry.id]); open(id); }}
        onReturnLink={history.length ? () => { open(history.at(-1)); setHistory(history.slice(0, -1)); } : undefined} />
    </div>)}</div> : <EmptyState>条目快照里还没有条目。</EmptyState>}
    <PageEnd loading={pages.loading} error={pages.error} nextCursor={page.nextCursor ?? null} onMore={pages.more}
      className="memory-help" errorText="这一页没读到" loadingText="正在读取下一页…" moreText="读取更多条目" endText="" />
  </>;
}
