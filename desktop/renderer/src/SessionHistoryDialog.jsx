import React, { useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import Field from './Field.jsx';
import Button from './Button.jsx';
import SessionHandoffDialog from './SessionHandoffDialog.jsx';
import { useSessionPages } from './pagedSelection.js';
import PageEnd from './PageEnd.jsx';
import Tooltip from './Tooltip.jsx';
import './session-history.css';
import { holdComposingEnter } from './imeComposition.js';
import { useSubmit } from './useSubmit.js';

export default function SessionHistoryDialog({ api, windowId, runner, running, locked, exportConversation, onSwitch, onClose, returnFocusRef }) {
  const [draft, setDraft] = useState(''), [search, setSearch] = useState({ text: '' });
  const query = search.text;
  const { data, loading, error: readError, more } = useSessionPages(api, windowId, search);
  const [viewing, setViewing] = useState(null);
  const switching = useSubmit(), exporting = useSubmit();
  const [exportId, setExportId] = useState(null), [exportStatus, setExportStatus] = useState('');
  const { error, setError } = exporting;
  const submitSearch = text => { setError(''); setSearch({ text }); };
  const change = item => {
    if (!item.localSessionId || item.runner !== runner || running || locked) return;
    return switching.run(async () => {
      try { return await onSwitch(item.localSessionId); }
      catch { setError('未能切换会话，请检查连接后重试。'); return false; }
    }, { onSuccess: changed => { if (changed) onClose(); } });
  };
  const exportOriginals = item => {
    if (!item.localSessionId) return;
    return exporting.run(async () => {
      setExportId(item.localSessionId); setExportStatus(''); setError('');
      try { return await exportConversation({ kind: 'session', windowId, localSessionId: item.localSessionId }); }
      catch { return { ok: false, error: { message: '导出原话没有完成，请检查连接后重试。' } }; }
    }, { onSuccess: result => {
      if (!result.ok) setError(result.error.message);
      else if (!result.canceled) setExportStatus(`已导出 ${result.count} 条原话。`);
    } });
  };
  return <Dialog className="session-history-dialog" title="会话记录" titleId="session-history-title" closeLabel="关闭会话记录" returnFocusRef={returnFocusRef} onCloseRequest={onClose} onSubmit={event => {
    event.preventDefault(); submitSearch(draft.trim());
  }}>
    <p className="ui-dialog-description">切换模型会话，窗口中的消息记录仍会保留。</p>
    <div className="session-history-search">
      <Field type="search" aria-label="搜索会话记录" placeholder="搜索标题、工单或交接正文" value={draft} onKeyDown={holdComposingEnter} onChange={event => { setDraft(event.target.value); if (!event.target.value) submitSearch(''); }} />
      <Button type="submit" size="compact">搜索</Button>
    </div>
    {error && <ErrorState>{error}</ErrorState>}
    {exportStatus && <p className="ui-dialog-description" role="status">{exportStatus}</p>}
    <div className="session-history-list" aria-busy={loading}>
      {!data && loading && <LoadingState>加载中…</LoadingState>}
      {data && !data.rows.length && data.page.nextCursor == null && <EmptyState>{query ? '没有找到匹配的会话。' : '暂无历史会话。'}</EmptyState>}
      {data?.rows.map(item => {
        const title = item.title || item.sessionId;
        const orders = item.orders || [];
        const orderText = orders.length === 1 ? [orders[0].id, orders[0].title].filter(Boolean).join(' ') : orders.map(order => order.id).join(' · ');
        const current = item.localSessionId && item.localSessionId === data.page.currentLocalSessionId;
        return <div className="session-history-row" key={item.localSessionId || item.sessionId} aria-current={current ? 'true' : undefined}>
          <div className="session-history-copy">
            <Tooltip text={title}><div className="session-history-title">{title}</div></Tooltip>
            {orderText && <Tooltip text={orderText}><div className="session-history-orders">{orderText}</div></Tooltip>}
            <div className="session-history-meta">{current && <span>当前 · </span>}{item.runner} · {new Date(item.lastActiveAt).toLocaleString()}</div>
          </div>
          <div className="session-history-actions">
            {exportConversation && <Tooltip text={item.localSessionId ? undefined : '这一段没有本地会话号，无法导出原话。'}><Button variant="ghost" size="compact" disabled={!item.localSessionId || exporting.pending} busy={exporting.pending && exportId === item.localSessionId} onClick={() => exportOriginals(item)}>导出原话</Button></Tooltip>}
            <Button variant="ghost" size="compact" onClick={() => setViewing(item)}>查看</Button>
            <Button size="compact" disabled={!item.localSessionId || item.runner !== runner || running || locked || switching.pending} onClick={() => change(item)}>切换</Button>
          </div>
        </div>;
      })}
      {(readError || (data && (data.rows.length > 0 || data.page.nextCursor != null))) && <PageEnd loading={loading} error={readError} nextCursor={data?.page.nextCursor} onMore={more} errorText="会话记录没能读到。" />}
    </div>
    {viewing && <SessionHandoffDialog key={viewing.localSessionId || viewing.sessionId} api={api} windowId={windowId} session={viewing} onClose={() => setViewing(null)} />}
  </Dialog>;
}
