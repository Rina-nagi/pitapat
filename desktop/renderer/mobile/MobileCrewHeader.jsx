import React from 'react';
import { groupMembers } from '../src/ConversationHeader.jsx';
import { statusText } from '../src/windowStatus.js';
import { orderStatusText } from '../src/orderStatus.js';
import { Status } from '../src/Conversation.jsx';
import Icon from '../src/Icon.jsx';
import { EmptyState } from '../src/StatusMessage.jsx';
import MobileIconButton from '../src/MobileIconButton.jsx';
import Tooltip from '../src/Tooltip.jsx';

export default function MobileCrewHeader({ name, crew, connected, onBack }) {
  const orders = crew.orders || [];
  const active = orders.filter(order => order.status !== 'closed').sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  const first = active[0], remaining = active.length - 1;
  const summary = !crew.ordersReady && !active.length ? '工单状态同步中' : first ? `${first.id} · ${orderStatusText(first.status)}` : '暂无活跃工单';
  const members = groupMembers({ agents: crew.agents, rooms: crew.rooms, avatars: crew.avatars, connected });
  return <div className="mobile-crew-heading">
    <div className="mobile-crew-title">
      <div className="mobile-heading"><strong>{name}</strong><small className="mobile-active-orders" role="status" aria-label={remaining > 0 ? `${summary} · 还有${remaining}张` : summary}><span className="mobile-order-dot" aria-hidden="true" /><span>{summary}{remaining > 0 && ` · +${remaining}`}</span></small></div>
      <MobileIconButton label="返回群列表" onClick={onBack}><Icon name="back" size={18} /></MobileIconButton>
    </div>
    <section className="mobile-crew-members" aria-label="群成员" tabIndex={0}>
      {!members.length && <EmptyState>还没有鼠鼠加入</EmptyState>}
      <ul>{members.map(({ id, name, avatar, status, model }) => <Tooltip key={id} text={`${name} · ${model || '模型未知'} · ${statusText(status)}`}><li data-member={id}>
        <span className="mobile-member-avatar"><img src={avatar} alt="" /><Status status={status} /></span>
        <span className="mobile-member-name">{name}</span>
        <small className={`mobile-member-state ${status}`}>{statusText(status)}</small>
      </li></Tooltip>)}</ul>
    </section>
  </div>;
}
