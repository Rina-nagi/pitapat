import React, { memo } from 'react';
import MeetingApprovalCard from './MeetingApprovalCard.jsx';
import ChatMessage from './Conversation.jsx';
import { visibleGroupMessages } from './groupMessages.js';
import { sameMessageProps } from './messageRenderProps.js';
import Tooltip from './Tooltip.jsx';
import { orderStatusText } from './orderStatus.js';

function OrderMessageContent({ message }) {
  const card = message.orderCard, date = new Date(message.date);
  return <Tooltip text={Number.isFinite(date.getTime()) ? date.toLocaleString() : undefined}><article className="group-order-card" data-chat-message-id={message.id} aria-label={`工单 ${card.id}`}>
    <header><span className="group-order-label">工单</span><span className="group-order-id">{card.id}</span><span className="group-order-state">{orderStatusText(card.status)}</span></header>
    <h3>{card.title}</h3>
    {card.fromStatus && <div className="group-order-transition">{orderStatusText(card.fromStatus)} → {orderStatusText(card.status)}</div>}
    {card.assignee && <div className="group-order-people">指派：{card.assignee}</div>}
    {card.comment && <Tooltip text={card.comment}><p>{card.comment}</p></Tooltip>}
  </article></Tooltip>;
}

const MemoizedOrderMessage = memo(OrderMessageContent, sameMessageProps);

export function OrderMessage(props) {
  return <MemoizedOrderMessage {...props} />;
}

export default function GroupConversation({ deviceId, attachmentRevision, messages, loadAttachment, meetingRequests = [], agents, avatars, onAnswerMeeting, meetingRequestsReady = false, fileContext, attachmentLocation, onOpenFile }) {
  const visible = [...visibleGroupMessages(messages), ...meetingRequests.map(request => ({ id: `meeting:${request.id}`, date: request.createdAt, meetingRequest: request }))].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  if (!visible.length) return <p className="connection-note">在这里和大家说句话吧。</p>;
  return visible.map(message => message.meetingRequest ? <MeetingApprovalCard key={JSON.stringify([deviceId, 'group', message.id])} request={message.meetingRequest} agents={agents} avatars={avatars} onAnswer={onAnswerMeeting} disabled={!meetingRequestsReady} /> : message.orderCard ? <OrderMessage key={JSON.stringify([deviceId, 'group', message.id])} message={message} /> : <ChatMessage deviceId={deviceId} attachmentRevision={attachmentRevision} group key={JSON.stringify([deviceId, 'group', message.id])} message={message} showTraces={false} plainText windowId="group" loadAttachment={loadAttachment} fileContext={fileContext} attachmentLocation={attachmentLocation} onOpenFile={onOpenFile} />);
}
