import React, { memo, useState } from 'react';
import Button from './Button.jsx';
import HomeAttachment from './HomeAttachment.jsx';
import MessageCopyButton from './MessageCopyButton.jsx';
import { QuotedPathText } from './MessageMarkdown.jsx';
import { homeDelivery, homeMessagePreview } from './homeGroupMessage.js';
import { messageTime } from './timeText.js';
import { sideWindowPresentation } from './sideWindowPresentation.js';
import { sameMessageProps, useMessageProps } from './messageRenderProps.js';
import Tooltip from './Tooltip.jsx';

function HomeGroupMessageContent({ message, sideWindows, client, connected, onRetry, onResize, fileContext, onOpenFile }) {
  const [expanded, setExpanded] = useState(false);
  const { preview, folded, length } = homeMessagePreview(message.content);
  const time = messageTime(message.time) ?? '时间未知';
  const attachments = message.attachments.map((attachment, index) => <HomeAttachment key={`${attachment.url}:${index}`} attachment={attachment} client={client} onResize={onResize} />);
  if (message.system) return <div className="home-system" data-chat-message-id={message.id}>
    <Button variant="ghost" size="compact" type="button" className="home-system-toggle" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>系统 · {time} · {Array.from(message.content.split('\n')[0]).slice(0, 100).join('')}</Button>
    {expanded && <div className="home-system-full"><p>{message.content}</p>{attachments}</div>}
  </div>;
  const retry = ['failed', 'unconfirmed-expired'].includes(message.delivery);
  const name = message.displayName || message.sender;
  const presentation = sideWindowPresentation(sideWindows, { name });
  return <article data-chat-message-id={message.id} className={`home-message${message.delivery ? ' home-outgoing' : ''}`}>
    <span className="home-avatar" aria-hidden="true">{Array.from(message.displayName || message.sender || '?')[0]}</span>
    <div className="home-message-body"><div className="home-message-meta">{presentation.thread || presentation.name !== name ? <Tooltip><span className="home-speaker" role="group" aria-label={name}><strong>{presentation.name}</strong>{presentation.thread && <small className="home-speaker-thread">{presentation.thread}</small>}</span></Tooltip> : <Tooltip text={name}><strong>{presentation.name}</strong></Tooltip>}<Tooltip text={message.timeSource === 'home' ? '家里的时刻' : '本机收到的时刻'}><time>{time}</time></Tooltip><MessageCopyButton message={message} /></div>
      <p data-copy-body className="home-message-text">{QuotedPathText({ text: expanded ? message.content : preview, fileContext, onOpenFile, cut: folded && !expanded })}</p>
      {folded && <Button variant="link" size="compact" className="home-expand" type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? '收起全文' : `展开全文（${length} 字）`}</Button>}
      {attachments}
      {message.delivery && <div className={`home-delivery ${retry ? 'failed' : ''}`} role="status">{retry ? <Button variant="link" size="compact" type="button" className="home-delivery-retry" disabled={!connected} onClick={() => onRetry(message.clientMessageId)}>{homeDelivery(message)}</Button> : homeDelivery(message)}</div>}
    </div>
  </article>;
}

const MemoizedHomeGroupMessage = memo(HomeGroupMessageContent, sameMessageProps);

export default function HomeGroupMessage(props) {
  return <MemoizedHomeGroupMessage {...useMessageProps(props)} />;
}
