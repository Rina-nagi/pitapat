import React from 'react';
import { ErrorState } from './StatusMessage.jsx';
import ChatMessage from './Conversation.jsx';
import { foldMeetingMessages } from './meetingMessages.js';

export default function MeetingMessages({ messages, deviceId, fileContext, onOpenFile, onOpenLink }) {
  const render = message => message.role === 'system'
    ? (message.error ? <div key={message.id} className="meeting-system" data-chat-message-id={message.id}><ErrorState>{message.text}</ErrorState></div> : <p key={message.id} className="meeting-system" data-chat-message-id={message.id}>{message.text}</p>)
    : <ChatMessage key={message.id} message={message} deviceId={deviceId} showTraces={false} fileContext={fileContext} onOpenFile={onOpenFile} onOpenLink={onOpenLink} />;
  return foldMeetingMessages(messages).map(message => message.skipped
    ? <details className="meeting-skipped" key={message.id} data-chat-message-id={message.skipped[0].id}><summary>{message.skipped.length}只鼠没有补充 · 展开看看</summary>{message.skipped.map(render)}</details>
    : render(message));
}
