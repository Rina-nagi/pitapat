import React, { useLayoutEffect, useMemo, useRef } from 'react';
import ThreadLog from './board/ThreadLog.jsx';
import { indexedTimeline, orderLogReader, orderTimelineReader } from './orderPages.js';
import { brainLabel } from './brainLabel.js';
import OrderDeliveryFlow from './OrderDeliveryFlow.jsx';
import OrderReviewActions from './OrderReviewActions.jsx';
import CloseButton from './CloseButton.jsx';
import { safeMarkdown } from './markdownRender.js';
import Tooltip from './Tooltip.jsx';
import './document.css';
import { EmptyState } from './StatusMessage.jsx';
import { flowTime, flowName, orderTimelineComment, orderLogText } from './deliveryFlow.js';
import { orderStatusText } from './orderStatus.js';

function planItems(value) {
  if (Array.isArray(value)) return value;
  try { return JSON.parse(value || '[]'); } catch { return []; }
}

function OrderMarkdown({ text }) {
  const root = useRef(null);
  useLayoutEffect(() => { root.current.replaceChildren(safeMarkdown(text)); }, [text]);
  return <div ref={root} className="document-markdown" />;
}

function OrderEvent({ title, body, ts }) {
  return <div className="order-detail-event"><p>{title}</p>{body && <p>{body}</p>}<time>{flowTime(ts, true)}</time></div>;
}

export function OrderDetailMeta({ id, status, onClose }) {
  return <div className="order-detail-meta"><code>{id}</code>{status && <span className="status-tag">{orderStatusText(status)}</span>}{onClose && <Tooltip text="回到工单列表"><CloseButton aria-label="回到工单列表" onClick={onClose} /></Tooltip>}</div>;
}

function statusMove(entry) {
  const to = orderStatusText(entry.status || entry.to);
  return entry.from ? `${orderStatusText(entry.from)} → ${to}` : to;
}

export default function OrderDetail({ api, order, providers, workspaces, agents, avatar, disabled, onRefresh, onClose }) {
  const readLogs = useMemo(() => orderLogReader(api, order.id), [api, order.id]);
  const firstPage = { cursor: order.timeline_cursor ?? null, count: order.timeline_count, length: order.timeline?.length || 0 };
  const readTimeline = useMemo(() => orderTimelineReader(api, order.id, () => firstPage), [api, order.id, order.timeline_cursor, order.timeline_count]);
  const submitted = [...(order.timeline || [])].reverse().find(entry => entry.status === 'submitted');
  const plan = planItems(order.plan);
  const delivery = submitted?.comment || order.agent_report;
  return <article className="order-detail"><header>
    <OrderDetailMeta id={order.id} status={order.status} onClose={onClose} />
    <h3>{order.title}</h3>
    <p className="order-detail-person">{avatar && <img src={avatar} alt="" />}{agents?.[order.assignee]?.displayName || (order.assignee ? flowName(order.assignee, workspaces) : '还没派人')}</p>
  </header>
    <dl className="fact-list">
      <OrderDeliveryFlow key={order.id} api={api} order={order} workspaces={workspaces} disabled={disabled} onRefresh={onRefresh} />
      <div><dt>模型</dt><dd>{brainLabel(order.brain, providers)}</dd></div>
    </dl>
    <section><h4>要做的</h4>{order.description ? <OrderMarkdown text={order.description} /> : <EmptyState>还没有说明。</EmptyState>}</section>
    {order.next && <section><h4>下一步</h4><p>{order.next}</p></section>}
    {order.blocked_by && <p>等 {order.blocked_by}</p>}
    {!!plan.length && <section><h4>计划</h4><ol className="order-detail-plan">{plan.map((item, index) => <li key={item.id || index}><span aria-label={item.done ? '做完了' : '还没做'}>{item.done ? '✓' : '○'}</span><p>{item.text}</p></li>)}</ol></section>}
    <section><h4>交上来的</h4>{delivery ? <OrderMarkdown text={delivery} /> : <EmptyState>还没有交付说明。</EmptyState>}</section>
    <OrderReviewActions key={`${order.id}-review`} api={api} order={order} workspaces={workspaces} disabled={disabled} onRefresh={onRefresh} />
    <section><h4>流转</h4><ThreadLog readPage={readTimeline} view={`${order.id}\u0000timeline`} latest={indexedTimeline(order)} cursor={order.timeline_cursor ?? null} moreText="更早的流转" loadingText="正在读更早的流转…" errorText="更早的流转没能读到。"
      renderEntry={entry => <OrderEvent key={entry.id} title={`${statusMove(entry)} · ${flowName(entry.actor, workspaces)}`} body={orderTimelineComment(entry)} ts={entry.ts} />} /></section>
    <section><h4>留言</h4><ThreadLog readPage={readLogs} view={`${order.id}\u0000logs`} latest={order.logs || []} cursor={order.logs_cursor ?? null} moreText="更早的留言" loadingText="正在读更早的留言…" errorText="更早的留言没能读到。"
      renderEntry={entry => <OrderEvent key={entry.id} title={flowName(entry.agent_name || entry.who, workspaces)} body={orderLogText(entry, workspaces)} ts={entry.ts} />} /></section>
  </article>;
}
