import React, { useEffect, useMemo, useState } from 'react';
import Icon from './Icon.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import IconButton from './IconButton.jsx';
import PageEnd from './PageEnd.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import { EditableAvatar } from './EditableIdentity.jsx';
import { windowIdentity } from './projectSidebarData.js';
import { createConversationSelectionReader } from './conversationSelectionReader.js';
import { mergeOrderRows, useOrderPages, useOrderStates } from './orderPages.js';
import OrderDetail, { OrderDetailMeta } from './OrderDetail.jsx';
import DeliveryFlowLine from './DeliveryFlowLine.jsx';
import OrderReviewActions from './OrderReviewActions.jsx';
import { deliveryFlowError } from './deliveryFlow.js';
import { orderStatusText } from './orderStatus.js';
import { OFFLINE_TEXT } from './board/board-data.js';

function OrderListState({ pages, empty, offline, filtered, onShowAll, onReload }) {
  if (!empty) return null;
  if (pages.error) return <ErrorState>工单读不到：{pages.error.detail || pages.error.message || deliveryFlowError(pages.error)}<Button onClick={onReload}>重新读取</Button></ErrorState>;
  if (offline) return <ErrorState>{OFFLINE_TEXT}，工单还没读到，连上后会自己读。<Button onClick={onReload}>重新读取</Button></ErrorState>;
  if (pages.loading || !pages.data) return <LoadingState>正在读取工单…</LoadingState>;
  return filtered ? <EmptyState>这个筛选下没有工单。<Button onClick={onShowAll}>查看全部工单</Button></EmptyState> : <EmptyState>还没有工单，派单以后会出现在这里。</EmptyState>;
}

export default function InspectorOrders({ api, open, request, onRequestOpened, connected, orderRows, orderSequences, refreshOrders, providers, agents = {}, avatars = {}, workspaces, sideWindows, onSaveAvatar, onOpen, statusPanels, mobile }) {
  const [search, setSearch] = useState(''), [filter, setFilter] = useState('All');
  const [selected, setSelected] = useState(request?.id || null), [detail, setDetail] = useState({ data: null, error: '', reading: false });
  useEffect(() => { if (request) { setSelected(request.id); onRequestOpened(request); } }, [request, onRequestOpened]);
  const q = search.trim(), enabled = open && connected !== false;
  const pages = useOrderPages(api, { enabled, q, status: filter });
  const states = useOrderStates(api, enabled);
  const rows = mergeOrderRows(pages.data?.rows ?? [], orderRows, { q, status: filter, ready: Array.isArray(pages.data?.rows) });
  const version = selected ? orderSequences?.[selected] ?? 0 : 0;
  const reader = useMemo(() => selected && enabled ? createConversationSelectionReader(`${selected}\u0000${version}`,
    signal => api(`/api/orders/${encodeURIComponent(selected)}?full=1`, { signal }), { failure: deliveryFlowError }) : null, [api, selected, version, enabled]);
  useEffect(() => {
    if (!reader) return;
    void reader.start(view => setDetail(previous => ({ ...view, data: view.data || previous.data })));
    return reader.dispose;
  }, [reader]);
  const reload = () => { refreshOrders?.(); void pages.reload(); void reader?.start(); };
  const shown = detail.data?.id === selected ? detail.data : null;
  const people = new Map(), personOf = reference => { if (!people.has(reference)) people.set(reference, windowIdentity(reference, workspaces, agents, sideWindows, avatars)); return people.get(reference); };
  const back = () => { setSelected(null); setDetail({ data: null, error: '', reading: false }); };
  return <div className="board-view">{selected ? <>
    {!shown && <OrderDetailMeta id={selected} onClose={back} />}
    {detail.error && <ErrorState>{detail.error}<Button onClick={reload} disabled={!enabled || detail.reading}>重新读取</Button></ErrorState>}
    {!shown ? !detail.error && <LoadingState>正在读取工单…</LoadingState> : <div className="board-scroll"><OrderDetail api={api} order={shown} providers={providers} workspaces={workspaces} agents={agents} avatar={shown.assignee ? personOf(shown.assignee).avatar : undefined} onClose={back} disabled={!enabled || detail.reading || !!detail.error} onRefresh={reload} /></div>}
  </> : <>
    <div className="board-search"><Icon name="search" size={14} /><Field aria-label="搜索工单" value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索工单…" /><IconButton aria-label="刷新工单" onClick={reload}><Icon name="forge" size={14} /></IconButton></div>
    <Field as="select" className="board-filter" aria-label="筛选状态" value={filter} onChange={event => setFilter(event.target.value)}>{['All', ...states].map(status => <option key={status} value={status}>{status === 'All' ? '全部' : orderStatusText(status)}</option>)}</Field>
    <div className="board-scroll">
      {statusPanels ? <OrderListState pages={pages} empty={!rows.length} offline={connected === false} filtered={!!q || filter !== 'All'} onShowAll={() => { setSearch(''); setFilter('All'); }} onReload={reload} /> : <>
        {pages.error && <ErrorState>{deliveryFlowError(pages.error)}</ErrorState>}
        {!pages.error && !rows.length && !pages.loading && <EmptyState>还没有工单，派单以后会出现在这里。</EmptyState>}
      </>}
      {rows.map(item => { const owner = item.assignee || item.owner, person = personOf(owner); return <div className="order-card" key={item.id}>
        <Button variant="ghost" className="order-card-open" onClick={() => (onOpen ? onOpen(item.id) : setSelected(item.id))}><div className="order-meta"><code>{item.id}</code><span className="order-status" data-status={item.status}>{orderStatusText(item.status)}</span></div><h3>{item.title}</h3></Button>
        <div className="board-owner">{mobile ? owner ? <><img src={person.avatar} alt="" /><span className="board-person-name">{person.name}</span></> : <span className="board-person-name">负责人 —</span> : <><EditableAvatar small src={person.avatar} name={person.name} onSave={person.id && onSaveAvatar ? blob => onSaveAvatar(person.id, blob) : undefined} /><span className="board-person-name">{person.name}</span></>}
          {mobile && <DeliveryFlowLine brief flow={item.delivery_flow} workspaces={workspaces} />}</div>
        {!mobile && <DeliveryFlowLine flow={item.delivery_flow} workspaces={workspaces} />}<OrderReviewActions api={api} order={item} workspaces={workspaces} disabled={!enabled || pages.loading || !!pages.error} onRefresh={reload} />
      </div>; })}
      {!(statusPanels && !rows.length) && <PageEnd nextCursor={pages.data?.page.nextCursor ?? null} loading={pages.loading} error={pages.error} onMore={pages.more} errorText="这一页没能读到。" endText={null} />}
    </div>
  </>}</div>;
}
