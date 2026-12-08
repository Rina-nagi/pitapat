import React, { useContext } from 'react';
import { OrdinaryConversation } from './ordinaryConversation.js';

export default function DeliveryNotice({ text, delivery, messageId }) {
  const ordinary = useContext(OrdinaryConversation);
  const centered = delivery === 'lifetick' || delivery === 'group' || delivery === 'watch';
  return <p className={`delivery-notice${ordinary && centered ? ' delivery-notice-centered' : ''}`} role="status" data-chat-message-id={messageId}>{ordinary && !centered && <span className="conversation-notice-slot" aria-hidden="true">·</span>}{ordinary ? <span>{text}</span> : text}</p>;
}
