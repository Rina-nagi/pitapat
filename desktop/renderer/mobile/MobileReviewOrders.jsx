import React from 'react';
import Button from '../src/Button.jsx';
import { LoadingState, ErrorState } from '../src/StatusMessage.jsx';
import DeliveryFlowLine from '../src/DeliveryFlowLine.jsx';
import { flowName, needsUserReview } from '../src/deliveryFlow.js';
import useMobileBoardRead from './useMobileBoardRead.js';

export default function MobileReviewOrders({ api, active, revision, workspaces, agents, onOpen }) {
  const read = useMobileBoardRead({ api, path: '/api/orders?open=1&brief=1', kind: 'list', active, revision, poll: true });
  const orders = (read.data || []).filter(needsUserReview);
  return <section className="mobile-review-orders" aria-label="等你验收"><h2>等你验收{read.data && <small> · {orders.length}{read.state === 'ok' && !orders.length && ' · 没有要验的单'}</small>}</h2>
    {read.state === 'loading' && <LoadingState>正在读取工单…</LoadingState>}
    {['error', 'offline'].includes(read.state) && <><ErrorState>{read.state === 'offline' ? '家里连不上，已有工单先留着。' : '工单没能读到，不代表没有等你验收的单。'}</ErrorState><Button onClick={read.reload}>再试一次</Button></>}
    {orders.map(order => <article key={order.id}><p className="order-detail-meta">{order.id} · 等你验收</p><h3>{order.title}</h3><p>{agents?.[order.assignee]?.displayName || (order.assignee ? flowName(order.assignee, workspaces) : '还没派人')}</p><DeliveryFlowLine flow={order.delivery_flow} workspaces={workspaces} /><div className="delivery-flow-actions"><Button onClick={() => onOpen(order.id)}>看这张单 ›</Button></div></article>)}
  </section>;
}
