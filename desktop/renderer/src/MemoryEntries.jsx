import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSubmitEach } from './useSubmit.js';
import { LoadingState, EmptyState, ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import MemoryEntryCard from './MemoryEntryCard.jsx';
import MemoryEntryEditor from './MemoryEntryEditor.jsx';
import { memoryError, memoryFeedback, memoryOffline, memoryTitle } from './memoryEntryPresentation.js';
import { readMemoryIds, readMemoryPage } from './memoryAddress.js';
import { editMemoryEntries, refreshMemoryCounts } from './memoryEntryEdits.js';
import useMemoryEntries from './useMemoryEntries.js';
import { isComposing } from './imeComposition.js';
import PageEnd from './PageEnd.jsx';

function memoryEntryView(rows, pinned) {
  const entries = rows.filter(row => row.matched).map(row => row.entry);
  const entriesById = new Map(rows.filter(row => !row.matched).map(({ entry }) => [entry.id, entry]));
  for (const entry of entries) entriesById.set(entry.id, entry);
  const pinnedEntry = !entries.some(entry => entry.id === pinned) && entriesById.get(pinned);
  return { entries, entriesById, visible: pinnedEntry ? [pinnedEntry, ...entries] : entries };
}

export default function MemoryEntries({ client, workspaceId, connected, onBusy, initialReviewOnly }) {
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState(() => ({ q: '', reviewOnly: initialReviewOnly }));
  const [lastLegacy, setLegacy] = useState(false);
  const { data, loading, error, more, edit } = useMemoryEntries(client, workspaceId, search, connected);
  const [expanded, setExpanded] = useState(null), [editing, setEditing] = useState(null), [deleting, setDeleting] = useState(null);
  const [linkOrigin, setLinkOrigin] = useState(null), [pinned, setPinned] = useState(null);
  const [notice, setNotice] = useState(''), [actionError, setActionError] = useState('');
  const available = useRef(connected);
  available.current = connected;
  const revision = client.revision?.();
  const { isPending, run } = useSubmitEach({ scope: [client, workspaceId, connected, revision] });
  const busy = isPending('write');
  const readTargets = useCallback((q, signal) => readMemoryPage(client, workspaceId, { q }, signal), [client, workspaceId, revision]);
  const readLinked = useCallback((ids, signal) => readMemoryIds(client, workspaceId, ids, signal), [client, workspaceId, revision]);
  const page = data?.page;
  const legacy = page?.legacy ?? lastLegacy;
  useEffect(() => { if (page) setLegacy(page.legacy); }, [page]);
  const start = (q, reviewOnly) => {
    if (isPending('write') || !connected) return;
    setSearch({ q, reviewOnly });
    setNotice(''); setActionError(''); setExpanded(null); setLinkOrigin(null); setPinned(null);
  };
  const read = () => start(legacy ? '' : search.q, !legacy && search.reviewOnly);
  useEffect(() => {
    setEditing(null); setDeleting(null); setLinkOrigin(null); setPinned(null);
    return () => onBusy(false);
  }, [client, workspaceId, connected, revision]);
  const write = async (id, options, apply, onError) => {
    if (!available.current) return;
    const { value, error } = await run('write', async ({ signal, current }) => {
      onBusy(true); setActionError(''); setNotice('');
      try {
        const result = await client.api(`/api/workspaces/${encodeURIComponent(workspaceId)}/memory/${encodeURIComponent(id)}${options.method === 'POST' ? '/approve' : ''}`, { ...options, signal });
        if (!current()) return;
        apply(result);
        if (!legacy) {
          try { await refreshMemoryCounts(client, workspaceId, search, signal, edit); }
          catch { if (current()) setActionError('修改已生效，但条目数没能更新，请刷新。'); }
        }
        return result;
      } finally {
        if (current()) onBusy(false);
      }
    }, { onError });
    if (error && !onError) throw error;
    return value;
  };
  const { entries, entriesById, visible } = memoryEntryView(data?.rows || [], pinned);
  const reviewOnly = !legacy && search.reviewOnly;
  const applyEdit = (before, after, targets) => editMemoryEntries(edit, { before, after, reviewOnly, targets });
  const save = (patch, targets) => write(editing, { method: 'PATCH', body: patch }, result => {
    applyEdit(entriesById.get(editing), result.entry, targets); setEditing(null); setNotice(`已保存。${memoryFeedback(result)}`);
  });
  const showWriteError = error => setActionError(memoryError(error));
  const approve = entry => write(entry.id, { method: 'POST' }, result => {
    applyEdit(entry, result.entry);
    if (reviewOnly && pinned === entry.id) { setPinned(null); setExpanded(null); setLinkOrigin(null); }
    setNotice('这条记忆留下了。');
  }, showWriteError);
  const remove = () => write(deleting.id, { method: 'DELETE' }, () => {
    applyEdit(deleting, null);
    setDeleting(null); setExpanded(null); setLinkOrigin(null); setPinned(null); setNotice('这条记忆已删除。');
  }, showWriteError);
  const openEntry = id => {
    const target = [...entriesById.keys()].find(key => String(key) === id);
    if (target === undefined) { setActionError('另一条不在当前列表里，可能已经被删除，请刷新列表。'); return false; }
    setPinned(entries.some(entry => entry.id === target) ? null : target);
    setExpanded(target); setEditing(null); setActionError('');
    requestAnimationFrame(() => document.getElementById(`memory-card-${target}`)?.scrollIntoView({ block: 'nearest' }));
    return true;
  };
  const openRelated = (from, to) => { if (openEntry(to)) setLinkOrigin({ from, to }); };
  const disabled = busy || !connected || !data;
  const controlsLocked = busy || editing !== null || !connected;
  const searchError = error ? memoryError(error) : '';
  const submitSearch = () => { if (!controlsLocked && !legacy) start(draft.trim(), reviewOnly); };
  const searchKey = event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (!isComposing(event)) submitSearch();
  };
  return <div className="memory-entries">
    <form className="memory-toolbar" onSubmit={event => { event.preventDefault(); submitSearch(); }}>
      <Field type="search" id="memory-search" label="搜索记忆" placeholder="标题、正文、focus 或钥匙" value={draft} maxLength={200} onKeyDown={searchKey} disabled={controlsLocked || legacy} onChange={event => { setDraft(event.target.value); if (!event.target.value && search.q) start('', reviewOnly); }} />
      <div className="memory-toolbar-actions"><SegmentedControl aria-label="条目状态"><Button aria-pressed={!reviewOnly} disabled={controlsLocked} onClick={() => { if (reviewOnly) start(search.q, false); }}>全部</Button><Button aria-pressed={reviewOnly} disabled={controlsLocked || legacy} onClick={() => { if (!reviewOnly) start(search.q, true); }}>待审{page ? ` ${page.reviewCount}` : ''}</Button></SegmentedControl><Button disabled={controlsLocked || loading || !data} onClick={read}>刷新</Button></div>
    </form>
    {legacy && <p className="memory-help">那台的后台是旧版，升级以后才能搜索和筛待审。</p>}
    {!data ? connected && loading ? <LoadingState>正在读取记忆条目…</LoadingState> : <div className="memory-actions"><ErrorState>{searchError || memoryOffline}</ErrorState><Button disabled={!connected} onClick={more}>重试</Button></div> : <>
      <p className="memory-count">共 {page.total} 条{(search.q || reviewOnly) && !page.legacy ? ` · 匹配 ${page.matched} 条` : ''}</p>
      {notice && <p className="memory-feedback" role="status">{notice}</p>}
      {actionError && !deleting && <ErrorState>{actionError}</ErrorState>}
      {!visible.length && !loading && !error && page.nextCursor == null && <EmptyState>{!page.total ? '还没有记忆条目，小机写下或导入以后会在这里。' : reviewOnly && !page.reviewCount ? '没有待审条目。' : '没有匹配的记忆条目。'}</EmptyState>}
      {!!visible.length && <div className="memory-entry-list">{visible.map(entry => <div id={`memory-card-${entry.id}`} key={entry.id}><MemoryEntryCard
        entry={entry} expanded={expanded === entry.id} busy={disabled} entriesById={entriesById}
        onToggle={() => { if (!busy) { setExpanded(expanded === entry.id ? null : entry.id); setEditing(null); setLinkOrigin(null); } }}
        onEdit={() => { setEditing(entry.id); setActionError(''); setNotice(''); }}
        onDelete={() => { setDeleting(entry); setActionError(''); }} onApprove={() => approve(entry)}
        onOpenSimilar={id => openRelated(entry.id, id)} onOpenLink={id => openRelated(entry.id, id)}
        onReturnLink={linkOrigin?.to === String(entry.id) ? () => { if (openEntry(String(linkOrigin.from))) setLinkOrigin(null); } : undefined}
      >{editing === entry.id && <MemoryEntryEditor key={entry.id} entry={entry} entriesById={entriesById} readTargets={legacy ? null : readTargets} readLinked={legacy ? null : readLinked} busy={busy} onSave={save} onCancel={() => setEditing(null)} />}</MemoryEntryCard></div>)}</div>}
      {!page.legacy && (loading || error || entries.length > 0 || page.nextCursor != null) && <PageEnd
        enabled={!busy} loading={loading} error={error} errorText={searchError} nextCursor={page.nextCursor} onMore={more} className="memory-help" />}
    </>}
    {deleting && <ConfirmDialog title="删除这条记忆？" titleId="memory-delete-title" confirmLabel="删除这条记忆" confirmDisabled={disabled} cancelDisabled={busy} closeDisabled={busy} onCloseRequest={() => { if (!isPending('write')) { setDeleting(null); setActionError(''); } }} onConfirm={remove}><p>将删除“{memoryTitle(deleting)}”及其钥匙，不能恢复。原话记录不会删除。</p>{actionError && <ErrorState>{actionError}</ErrorState>}</ConfirmDialog>}
  </div>;
}
