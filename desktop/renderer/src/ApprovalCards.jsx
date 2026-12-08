import React from 'react';
import ApprovalCard from './ApprovalCard.jsx';

export function approvalRequests(room, pendingOnly = false) {
  return Object.values(room?.approvals || {}).filter(request => (request.tool || request.title) && !(pendingOnly && request.decision));
}

export default function approvalCards({ client, crew, windowId, room, name, ready, title, pendingOnly = false }) {
  const requests = approvalRequests(room, pendingOnly);
  return requests.map(request => <ApprovalCard key={client.key('approval', windowId, request.requestId)} request={{ ...request, title: title(request, name) || request.title }} name={name} onAnswer={decision => crew.answerApproval(windowId, request.requestId, decision)} disabled={!ready || crew.approvalStream !== windowId || room?.disconnected || !room?.approvalsReady} />);
}
