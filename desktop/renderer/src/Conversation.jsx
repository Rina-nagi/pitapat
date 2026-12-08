import { FileIcon } from '@phosphor-icons/react/dist/csr/File';
import Icon from './Icon.jsx';
import Button from './Button.jsx';
import { LoadingState } from './StatusMessage.jsx';
import CloseButton from './CloseButton.jsx';
import ThoughtMark from './ThoughtMark.jsx';
import { CopyTextButton } from './MessageCopyButton.jsx';
import CompactionNotice from './CompactionNotice.jsx';
import WashNotice from './WashNotice.jsx';
import BackgroundTaskAction, { BackgroundTaskSummary } from './BackgroundTaskAction.jsx';
import ActivityArc from './ActivityArc.jsx';
import { byteSize } from './byteSize.js';
import { OrdinaryConversation } from './ordinaryConversation.js';
import RoundActions, { holdsRoundEnd, replyDone, roundEnd } from './RoundActions.jsx';
import CommandOutput from './CommandOutput.jsx';
import DeliveryNotice from './DeliveryNotice.jsx';
import FlowEvent, { conversationHidesFlow } from './FlowEvent.jsx';
import MainWindowMessageRow, { ConversationReceipt } from './MainWindowMessageRow.jsx';
import LiveOutput from './LiveOutput.jsx';
import MessageMarkdown, { QuotedPathText } from './MessageMarkdown.jsx';
import ImageViewer from './ImageViewer.jsx';
import ProcessGroup from './ProcessGroup.jsx';
import { elapsed, messageTime } from './timeText.js';
import ProcessSummary from './ProcessSummary.jsx';
import { useLiveClock } from './liveDuration.js';
import { thoughtLabel, toolOutcome } from './traceLabels.js';
import { avatarFor } from './avatars.js';
import { createConversationSelectionReader } from './conversationSelectionReader.js';
import { statusGroup, statusText } from './windowStatus.js';
import toolTitle from './toolTitle.js';
import { sameMessageProps, useMessageProps } from './messageRenderProps.js';
import React, { createContext, memo, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Tooltip from './Tooltip.jsx';
export function Status({ status, label }) { return <i className={`status-dot ${status === 'busy' || status === 'starting' ? 'working' : status === 'offline' || status === 'unspawned' ? 'stopped' : statusGroup(status).key === 'error' ? 'failed' : status}`} aria-label={label ?? statusText(status)} role="img" />; }
const text = value => value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2);
function ThoughtTrace({ trace, ordinary }) {
  const running = trace.status === 'running';
  const now = useLiveClock(running);
  const heading = <><ThoughtMark /><span>{thoughtLabel(trace, now)}</span></>;
  if (!trace.text) return <div className="thought-row">{heading}</div>;
  return <details className="thought-row" open={running || undefined}><summary>{heading}{!ordinary && <span className="thought-chevron" aria-hidden="true">▸</span>}</summary>{running ? <LiveOutput text={trace.text} /> : <pre>{trace.text}</pre>}</details>;
}
export function Trace({ trace, open, onOpenChange }) {
  const arc = useContext(OrdinaryConversation);
  if (trace.type === 'flow') return <FlowEvent event={trace} />;
  if (trace.type === 'thought') return <ThoughtTrace trace={trace} ordinary={arc} />;
  const running = trace.status === 'running';
  const now = useLiveClock(running);
  const outcome = toolOutcome(trace, now);
  const iconOnly = arc && (trace.status === 'done' || trace.status === 'error');
  const output = text(trace.output), command = text(trace.input);
  const title = toolTitle({ name: trace.name || trace.label, display: trace.display });
  const heading = <><span className="trace-indicator" role={iconOnly ? 'img' : undefined} aria-label={iconOnly ? outcome : undefined}>{running ? arc ? <ActivityArc animated trace /> : <i className="trace-spinner" aria-label="运行中" /> : trace.status === 'done' ? '✓' : '×'}</span><Tooltip text={title}><span className="trace-title">{title}</span></Tooltip>{!iconOnly && <span className="trace-outcome">{outcome}</span>}</>;
  if (!running && !command && !output) return <div className={`trace-block ${trace.status}`}><div className="trace-heading">{heading}</div></div>;
  const body = running ? output ? <LiveOutput text={output} /> : <pre>等待输出…</pre> : output ? <pre>{output}</pre> : null;
  return <details className={`trace-block ${trace.status}`} open={open} onToggle={event => onOpenChange(event.currentTarget.open)}><summary>{heading}{!arc && <span className="trace-chevron" aria-hidden="true">⌄</span>}</summary><div className="trace-output">{command && <pre className="trace-command">{command}</pre>}{body}</div></details>;
}

function MessageBody({ plainText, ...props }) {
  return plainText ? <p data-copy-body className="message-text"><QuotedPathText {...props} /></p> : <MessageMarkdown {...props} />;
}

function renderBackgroundItem(item, disclosure, onOpen) {
  return disclosure.summary ? <BackgroundTaskSummary events={item.events} /> : <BackgroundTaskAction events={item.events} onOpen={onOpen} headingOnly={!onOpen} />;
}

function BackgroundTaskMessage({ message, onOpen }) {
  const ordinary = useContext(OrdinaryConversation);
  const events = message.backgroundTaskGroup || [message.backgroundTask];
  return <BackgroundTaskAction events={events} onOpen={onOpen} headingOnly={ordinary && !onOpen} messageId={message.id} />;
}

function turnProcessItem(item, disclosure, onOpen) {
  if (item.type === 'background-action') return renderBackgroundItem(item, disclosure, onOpen);
  if (disclosure?.summary) return <ProcessSummary item={item} />;
  if (item.type === 'flow') return <FlowEvent key={item.id} event={item} />;
  if (item.type === 'thought') return <Trace key={item.id} trace={item} />;
  return <Trace key={item.id} trace={item} {...disclosure} />;
}

function TurnEnd({ turn, phase, children }) {
  const incomplete = phase === 'incomplete' || turn.incomplete;
  return <div className={`turn-total${incomplete ? ' is-incomplete' : ''}`}><span aria-hidden="true">{incomplete ? '×' : '✓'}</span><span>{elapsed(turn.durationMs)}</span>{children}</div>;
}

export function TurnTimeline({ turn, phase, plainText, onOpenLink, fileContext, onOpenFile, activity, disconnected, waiting, onOpenBackgroundTask, showEnd = true }) {
  const completed = phase !== 'streaming';
  const live = !completed && activity && activity.endedAt == null && !disconnected;
  const parts = [];
  let process = [], groups = 0;
  const flush = (beforeText = false) => {
    if (!process.length && (beforeText || !live)) return;
    parts.push(<ProcessGroup key={`process-${groups++}`} items={process} completed={completed} status={!beforeText && live && (waiting || !process.length || activity.phase === 'waiting_model' && !process.some(item => item.status === 'running')) ? <ProcessSummary activity={activity} waiting={waiting} /> : null} renderItem={(item, disclosure) => turnProcessItem(item, disclosure, onOpenBackgroundTask)} />);
    process = [];
  };
  for (const item of turn.items || []) {
    if (item.type === 'text') {
      flush(true);
      parts.push(<div className="turn-text" data-turn-item={item.id} key={item.id}><MessageBody plainText={plainText} text={item.text || ''} onOpenLink={onOpenLink} fileContext={fileContext} onOpenFile={onOpenFile} /></div>);
    } else if (!(item.type === 'flow' && conversationHidesFlow(item))) {
      // flow items the conversation deliberately hides must not pad a process
      // group: a group of only raw rows would render as an empty disclosure.
      process.push(item);
    }
  }
  flush();
  return <div className="turn-timeline">{parts}{showEnd && completed && <TurnEnd turn={turn} phase={phase} />}</div>;
}

const deliveryLabel = (message, loginNeeded = false) => message.loginHeld || (loginNeeded && message.role === 'user' && message.interjection === 'pending') ? '攒着，登录好了一起递'
  : message.sendFailed ? `send failed · ${message.sendFailed}`
    : message.interjection === 'pending' ? '插话中…'
    : message.interjection === 'undelivered' ? '没递到'
      : Number.isSafeInteger(message.queueAhead) && message.queueAhead > 0
        ? `queued · ${message.queueAhead} ${message.queueAhead === 1 ? 'turn' : 'turns'} ahead` : null;

function conversationNotice(message, { washLocked, onOpenBackgroundTask, ordinary, loginNeeded }) {
  if (message.backgroundTask) return <BackgroundTaskMessage message={message} onOpen={onOpenBackgroundTask} />;
  if (message.flow?.mainWindowPresentation) return <MainWindowMessageRow event={message.flow} messageId={message.id} />;
  if (message.flow) return <FlowEvent event={message.flow} standalone messageId={message.id} />;
  if (message.washResult) return <WashNotice wash={message.washResult} washLocked={washLocked} messageId={message.id} />;
  if (message.washHint) return <p className="wash-hint" role="status" data-chat-message-id={message.id}>{ordinary ? <><span className="conversation-notice-slot" aria-hidden="true">·</span><span>{message.text}</span></> : message.text}</p>;
  if (message.compaction) return <CompactionNotice compaction={message.compaction} messageId={message.id} />;
  if (message.separator) return <p className="session-separator" data-chat-message-id={message.id}>— {message.text} —</p>;
  if (ordinary && message.delivery === 'background') return <ConversationReceipt title={message.text} text={message.deliveryContent} phase="background" messageId={message.id} />;
  if (message.delivery && message.delivery !== 'background') return <DeliveryNotice text={message.text} delivery={message.delivery} messageId={message.id} />;
  if (message.command) {
    const stamp = new Date(message.date);
    const queueState = deliveryLabel(message, loginNeeded);
    return <p className="command-row" data-chat-message-id={message.id}><span className="command-marker">命令</span><code>{message.text}</code>{queueState && <span className="command-queue-state">{queueState}</span>}{Number.isFinite(stamp.getTime()) && <time dateTime={stamp.toISOString()}>{stamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>}</p>;
  }
  if (message.commandOutput) return <CommandOutput text={message.text} command={message.commandOutput.command} messageId={message.id} />;
  return null;
}

function ChatMessageContent({ deviceId, attachmentRevision, group = false, message, roundAction, roundDisabled, onRoundAction, washLocked, onOpenBackgroundTask, showTraces = true, plainText, activity, disconnected, waiting, loginNeeded = false, loadAttachment, windowId, onOpenLink, fileContext, attachmentLocation, onOpenFile }) {
  const ordinary = useContext(OrdinaryConversation);
  const notice = conversationNotice(message, { washLocked, onOpenBackgroundTask, ordinary, loginNeeded });
  const segment = message.timelineSegment, showEnd = segment?.final !== false;
  const { round, end } = roundAction ?? { round: null, end: !notice && showEnd && message.role === 'assistant' && replyDone(message) ? roundEnd(message) : null };
  const actions = round && <RoundActions round={round} disabled={roundDisabled} onAction={onRoundAction} />;
  const relay = message.mainWindowReply;
  const copy = end?.copyText && <CopyTextButton text={end.copyText} />;
  const footer = end?.turn && showTraces && (!end.relay || Number.isFinite(end.turn.durationMs)) && <TurnEnd turn={end.turn} phase={end.phase}>{copy}{actions}</TurnEnd>;
  const ending = footer || ((copy || actions) && <div className="message-tail">{copy}{actions}</div>);
  if (notice) return ending && holdsRoundEnd(message) ? <>{notice}{ending}</> : notice;
  const date = new Date(message.date); const valid = Number.isFinite(date.getTime());
  // 1v1 里小机的消息：工具块 → 文字 → 图片和文件（群聊 showTraces=false、她自己发的 role=user，都保持图在字上）。
  const attachmentsLast = showTraces && message.role === 'assistant';
  const attachments = <AttachmentList deviceId={deviceId} attachmentRevision={attachmentRevision} group={group} attachments={message.attachments} loadAttachment={loadAttachment} windowId={windowId} attachmentLocation={attachmentLocation} onOpenFile={onOpenFile} />;
  const deliveryState = deliveryLabel(message, loginNeeded);
  const messageFileContext = !showTraces || message.role === 'assistant' ? fileContext : undefined;
  const messageOpenFile = messageFileContext ? onOpenFile : undefined;
  const messageTraces = message.traces?.filter(trace => !(trace.type === 'flow' && conversationHidesFlow(trace)));
  const timeline = showTraces && message.turn
    ? <TurnTimeline turn={message.turn} phase={message.phase} plainText={plainText} onOpenLink={onOpenLink} fileContext={messageFileContext} onOpenFile={messageOpenFile} activity={activity} disconnected={disconnected} waiting={waiting} showEnd={false} onOpenBackgroundTask={onOpenBackgroundTask} /> : null;
  const process = timeline || (showTraces && messageTraces?.length > 0 && <ProcessGroup items={messageTraces} completed={message.phase !== 'streaming'} renderItem={(trace, disclosure) => disclosure.summary ? <ProcessSummary item={trace} /> : <Trace key={trace.id} trace={trace} {...disclosure} />} />);
  if (relay && showEnd) return <><MainWindowMessageRow event={relay} messageId={message.id}>{process || message.attachments?.length ? <>{process}{attachments}</> : null}</MainWindowMessageRow>{ending}</>;
  const identity = segment?.continuation
    ? !ordinary && <header className="message-identity timeline-continuation-identity"><span aria-hidden="true">↳</span></header>
    : <header className="message-identity"><img className="avatar-image" src={message.avatar || avatarFor(message.name, message.role)} alt="" /><div><strong>{message.name}</strong><time dateTime={valid ? date.toISOString() : undefined}>{messageTime(message.date) ?? '—'}</time></div></header>;
  const article = <article data-chat-message-id={message.id} data-chat-source-id={segment?.sourceId ?? message.id} className={`chat-message ${message.role === 'user' ? 'user-message sent-message' : 'assistant-message'}${segment?.continuation ? ' timeline-continuation' : ''}${ordinary && segment?.final === false ? ' timeline-interrupted' : ''}`}>{identity}<div className="message-body">{!attachmentsLast && attachments}{process}{!timeline && typeof message.text === 'string' && message.text.trim() && <MessageBody plainText={plainText} text={message.text} streaming={message.phase === 'streaming'} onOpenLink={onOpenLink} fileContext={messageFileContext} onOpenFile={messageOpenFile} />}{attachmentsLast && attachments}{deliveryState && <div className={`message-delivery-state${message.sendFailed ? ' failed' : ''}`}><span>{deliveryState}</span>{valid && <time dateTime={date.toISOString()}>{date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>}</div>}{showEnd && showTraces && message.phase === 'incomplete' && <span className="message-end-state">Turn incomplete · output above is kept</span>}{ending}</div></article>;
  return article;
}

const MemoizedChatMessage = memo(ChatMessageContent, sameMessageProps);

export default function ChatMessage(props) {
  return <MemoizedChatMessage {...useMessageProps(props)} />;
}

const imageType = file => /^image\/(png|jpeg|gif|webp)$/.test(file.type || '') || (!file.type && /\.(png|jpe?g|gif|webp)$/i.test(file.name || ''));

export const ConversationOccluded = createContext(false);

function observeIntersection(card, enter) {
  let observer = new IntersectionObserver(entries => {
    if (!observer || !entries.some(entry => entry.isIntersecting)) return;
    stop();
    enter();
  });
  const stop = () => { observer?.disconnect(); observer = null; };
  observer.observe(card);
  return stop;
}

function useAttachmentInView(card, source, sized) {
  const occluded = useContext(ConversationOccluded);
  const [seen, setSeen] = useState(null);
  const needsIntersection = sized && typeof IntersectionObserver === 'function';
  useLayoutEffect(() => {
    if (seen !== null && seen !== source) setSeen(null);
    if (!needsIntersection || occluded || seen === source) return;
    return observeIntersection(card.current, () => setSeen(source));
  }, [card, source, needsIntersection, occluded, seen]);
  return !needsIntersection || seen === source;
}

export function Attachment({ deviceId, attachmentRevision, group = false, attachment, onRemove, loadAttachment, windowId, attachmentLocation, onOpenFile }) {
  const file = attachment.file || attachment, isImage = imageType(file);
  const source = attachment.file || JSON.stringify([deviceId, attachmentRevision, group ? 'group' : 'window', windowId, attachment.path, file.name, file.type, file.size]);
  const [preview, setPreview] = useState(null), [failed, setFailed] = useState(false), [expanded, setExpanded] = useState(false), [retry, setRetry] = useState(0);
  const card = useRef(null);
  const sized = isImage && !attachment.file && !!(attachment.width && attachment.height);
  const canRead = useAttachmentInView(card, source, sized);
  useEffect(() => {
    setPreview(null); setFailed(false); setExpanded(false);
    if (!isImage || !canRead) return;
    let url;
    const reader = createConversationSelectionReader(source, async () => {
      const blob = attachment.file || await loadAttachment?.(windowId, attachment, group);
      if (!blob) throw new Error('Image unavailable');
      return blob;
    });
    void reader.start(({ data, error }) => {
      if (error) { setFailed(true); return; }
      if (!url && data) {
        url = URL.createObjectURL(data); setPreview({ source, url });
      }
    });
    return () => { reader.dispose(); if (url) URL.revokeObjectURL(url); };
  }, [source, isImage, loadAttachment, retry, canRead]);
  const url = preview?.source === source ? preview.url : null;
  const suffix = file.name?.split('.').pop();
  const body = <>{isImage && !failed ? <Button variant="ghost" type="button" className="attachment-image" aria-label={`查看图片 ${file.name}`} disabled={!url} onClick={() => setExpanded(true)}>{url ? <img src={url} alt={file.name} onError={() => setFailed(true)} /> : <LoadingState as="span">加载中…</LoadingState>}</Button> : <><div className="file-thumbnail"><FileIcon size={21} weight="light" aria-hidden="true" /><span>{suffix && suffix !== file.name ? suffix.slice(0, 5).toUpperCase() : 'FILE'}</span></div><div className="file-info"><span className="file-name">{file.name}</span><span className="file-meta">{byteSize(file.size)}</span>{failed && <Button variant="link" size="compact" className="attachment-retry" type="button" onClick={() => setRetry(value => value + 1)}>图片未载入 · 重试</Button>}</div></>}
    {expanded && url && !failed && <ImageViewer modal url={url} name={file.name} onClose={() => setExpanded(false)} />}</>;
  const title = `${file.name} · ${byteSize(file.size)}`;
  if (!isImage && !onRemove && attachmentLocation && attachment.path && onOpenFile) return <Tooltip text={title}><Button variant="card" type="button" className="attachment-card file-card attachment-file-button" aria-label={`打开 ${file.name}`} onClick={() => onOpenFile({ deviceId, location: attachmentLocation, path: attachment.path, name: file.name })}>{body}</Button></Tooltip>;
  const dimensions = sized && !failed ? { '--attachment-width': `${attachment.width}px`, '--attachment-ratio': attachment.width / attachment.height } : undefined;
  const content = <Tooltip text={title}><div ref={sized ? card : undefined} className={`attachment-card ${isImage && !failed ? 'image-card' : 'file-card'}${dimensions ? ' attachment-card--sized' : ''}`} style={dimensions}>{body}</div></Tooltip>;
  return onRemove ? <div className="attachment-draft">{content}<CloseButton type="button" className="remove-attachment close-button" iconSize={12} aria-label={`移除 ${file.name}`} onClick={() => onRemove(attachment.id)} /></div> : content;
}

export function AttachmentList({ deviceId, attachmentRevision, group = false, attachments, onRemove, loadAttachment, windowId, attachmentLocation, onOpenFile, children }) {
  if (!attachments?.length) return null;
  return <div className="attachment-list" aria-label="附件">{attachments.map((attachment, index) => <Attachment deviceId={deviceId} attachmentRevision={attachmentRevision} group={group} key={JSON.stringify([deviceId, attachment.id || attachment.path || index])} attachment={attachment} onRemove={onRemove} loadAttachment={loadAttachment} windowId={windowId} attachmentLocation={attachmentLocation} onOpenFile={onOpenFile} />)}{children}</div>;
}
