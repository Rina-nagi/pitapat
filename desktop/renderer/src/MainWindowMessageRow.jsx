import React, { useContext } from 'react';
import ActivityArc from './ActivityArc.jsx';
import { OrdinaryConversation } from './ordinaryConversation.js';
import { CaretRightIcon } from '@phosphor-icons/react/dist/csr/CaretRight';
import { BellSimpleIcon } from '@phosphor-icons/react/dist/csr/BellSimple';
import { EnvelopeSimpleIcon } from '@phosphor-icons/react/dist/csr/EnvelopeSimple';
import './main-window-message.css';

export function ConversationReceipt({ title, text, phase, messageId, children }) {
  const ordinary = useContext(OrdinaryConversation);
  const Icon = ordinary && (phase === 'background' ? BellSimpleIcon : phase === 'received' ? EnvelopeSimpleIcon : null);
  const className = Icon ? 'main-window-message is-incoming' : 'main-window-message';
  const hasText = typeof text === 'string' && text.length > 0;
  const openable = Boolean(children) || hasText;
  const heading = <>
    {Icon && <Icon className="main-window-message-icon" size={16} weight="light" aria-hidden="true" />}
    {phase === 'started' && <ActivityArc animated arc={ordinary} />}
    {phase === 'done' && <span className="main-window-message-mark" aria-hidden="true">✓</span>}
    <span className="main-window-message-title">{title}</span>
    {phase === 'failed' && <span className="main-window-message-status"><span aria-hidden="true">× </span>未发出</span>}
    {openable && !Icon && !['started', 'done', 'failed'].includes(phase) && <CaretRightIcon className="main-window-message-caret" size={16} weight="light" aria-hidden="true" />}
  </>;
  return openable ? <details className={className} data-phase={phase} data-chat-message-id={messageId}>
    <summary className="main-window-message-heading">{heading}</summary>
    {children && <div className="main-window-message-process">{children}</div>}
    {hasText && <p className="main-window-message-body">{text}</p>}
  </details> : <div className={className} data-phase={phase} data-chat-message-id={messageId}>
    <div className="main-window-message-heading" role="status">{heading}</div>
  </div>;
}

export default function MainWindowMessageRow({ event, messageId, children }) {
  const { phase, answer } = event.mainWindowMessage;
  const lines = typeof event.text === 'string' ? event.text.split('\n') : [];
  const disclosure = phase === 'received' || phase === 'answer';
  const { peerName } = event.mainWindowPresentation;
  const target = peerName ? `「${peerName}」` : '';
  const originalHeading = disclosure ? lines.shift()?.replace(/：$/, '') : event.text;
  const title = phase === 'started' ? `正在回复副窗${target}`
    : phase === 'done' && target ? `回复副窗${target}`
      : phase === 'received' && target ? `收到副窗${target}的来信`
        : phase === 'answer' && target ? `主窗${target}回话` : originalHeading;
  return <ConversationReceipt title={title} text={disclosure ? lines.join('\n') : answer} phase={phase} messageId={messageId}>{children}</ConversationReceipt>;
}
