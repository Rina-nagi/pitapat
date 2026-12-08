import React, { useState } from 'react';
import Button from '../src/Button.jsx';
import { LoadingState, ErrorState } from '../src/StatusMessage.jsx';
import OrderDetail from '../src/OrderDetail.jsx';
import useMobileBoardRead from './useMobileBoardRead.js';

export default function MobileOrderDetail({ api, id, active, connected, revision, workspaces, providers, agents }) {
  const [refresh, setRefresh] = useState(0);
  const read = useMobileBoardRead({ api, path: `/api/orders/${encodeURIComponent(id)}?full=1`, kind: 'order', active, revision: `${revision}:${refresh}`, poll: true });
  return <section className="mobile-page mobile-order-detail" aria-label="工单详情">
    {read.state === 'loading' && <LoadingState>正在读取工单…</LoadingState>}
    {['error', 'offline'].includes(read.state) && <><ErrorState>{read.state === 'offline' ? '家里连不上，已有内容先留着，连接恢复后再操作。' : '这张工单没能读到，请重试或返回看板。'}</ErrorState><Button onClick={read.reload}>再试一次</Button></>}
    {read.data && <OrderDetail key={id} api={api} order={read.data} workspaces={workspaces} providers={providers} agents={agents} disabled={!active || !connected || read.state !== 'ok'} onRefresh={() => setRefresh(value => value + 1)} />}
  </section>;
}
