import React, { useRef } from 'react';
import { createPortal } from 'react-dom';
import ChatMessage from '../src/Conversation.jsx';
import ApprovalCard from '../src/ApprovalCard.jsx';
import { browserApprovalTitle } from '../src/BrowserPanel.jsx';
import { messageIdentity } from '../src/profileActions.js';
import { avatarFor } from '../src/avatars.js';
import { conversationMessageTimeline } from '../src/messageTimeline.js';
import { historyMessages } from '../src/historyRows.js';
import { liveRoundMessage } from '../src/mainWindowFlow.js';
import { useChatScrollFollow, useReadPosition, rememberKey } from '../src/scrollFollow.js';
import { ChatScrollCommit } from '../src/scrollFollowGeometry.js';
import { useScrollPortalTarget } from '../src/scrollPortalTarget.js';
import OlderEdge from '../src/OlderEdge.jsx';
import JumpToLatest from '../src/JumpToLatest.jsx';
import MessageCopyProvider from '../src/MessageCopyProvider.jsx';
import MobileComposer from './MobileComposer.jsx';
import ConversationNotices from '../src/ConversationNotices.jsx';
import { sideWindowFor } from '../src/sideWindows.js';
import ActivityIndicator from '../src/ActivityIndicator.jsx';
import WashNotice from '../src/WashNotice.jsx';
import { EmptyState, LoadingState } from '../src/StatusMessage.jsx';
import { roundActionMessages, roundsBusy } from '../src/RoundActions.jsx';
import { turnRunning, windowStatus } from '../src/windowStatus.js';
import { OrdinaryConversation } from '../src/ordinaryConversation.js';
import AroundSegmentView from '../src/AroundSegmentView.jsx';
import SearchJumpNotices, { JumpFailureCard } from '../src/SearchJumpNotices.jsx';
import useSearchHitFocus from '../src/useSearchHitFocus.js';
import useJumpMode from '../src/useJumpMode.js';
import { FindBar, FindList } from './MobileWindowFind.jsx';

export const openMobileChatLink = url => window.open(url, '_blank', 'noopener,noreferrer');

function LatestMessages({ crew, client, selected, connected, under, messages, renderRows, focus, onFocusMissing, renderComposer }) {
  const room = crew.rooms[selected], agent = crew.agents[selected];
  const autoWashing = room?.wash?.phase === 'start' && room.wash.auto;
  const liveMessage = !autoWashing && liveRoundMessage(messages, room?.active);
  const approvals = Object.values(room?.approvals || {}).filter(request => request.tool || request.title);
  const ready = crew.transport === 'ready', name = agent?.displayName || selected;
  // 「这台设备发出去的」按 clientMessageId 认：crew.send 一进来就插乐观行（optimistic:true），
  // 服务端落库后历史把同一个 clientMessageId 带回来。别的设备上她发的 clientMessageId 这里没见过，照数新消息。
  // 渲染期登记只是幂等的 Set.add；钩子数新消息的布局效果在同一批 commit 里跑得比被动效果早，登记必须赶在它前面。
  const sentOwn = useRef(new Set());
  for (const message of messages) if (message.optimistic && message.clientMessageId) sentOwn.current.add(message.clientMessageId);
  const follow = useChatScrollFollow({ items: messages, ownOf: message => !!(message.clientMessageId && sentOwn.current.has(message.clientMessageId)), stickDeps: [room?.approvals], anchorSelector: '[data-chat-message-id]' });
  // ⑧c-2：记上次读到哪/回来放回去/到顶读更早。转场里垫底那页（under）不记不读不翻。
  const position = useReadPosition({ follow, messages, windowed: true, storageKey: rememberKey(client.deviceId, selected), under, paging: room?.paging, readOlder: () => crew.readOlder(selected), reportKeep: ids => crew.noteKeep(selected, ids) });
  useSearchHitFocus(follow, position.messages, focus, onFocusMissing);
  // 发送的真实结果只看 onSend 的返回（MobileApp send 原样回 crew.send 的 boolean；早退/异常都算没发成）。
  const toBottomAfter = onSend => async () => {
    const ok = await onSend();
    if (ok === true) follow.resetToBottom();
    return ok;
  };
  const roundActions = roundActionMessages(messages, room?.rounds, room?.active, roundsBusy(room, windowStatus(agent, room)));
  const [attachmentShelf, setAttachmentShelf] = useScrollPortalTarget(follow);
  return <>
    <MessageCopyProvider key={`${client.deviceId}:${selected}`} scrollRef={follow.scrollRef} enabled onProcessLayout={follow.onProcessLayout}>
    <OrdinaryConversation.Provider value={true}>
    <ChatScrollCommit capture={follow.captureBeforeLayout}>
    <div ref={follow.scrollRef} className="mobile-messages ordinary-conversation" role="log" aria-label="消息记录" onLoad={follow.onMediaLoad} {...position.scrollHandlers}>
      {messages.length > 0 && <OlderEdge paging={position.paging} onRetry={position.retryOlder} />}
      {!messages.length && !approvals.length && (connected ? <EmptyState>开始聊聊吧。</EmptyState> : <LoadingState>正在读取消息…</LoadingState>)}
      {renderRows(position.messages, { roundActions, liveMessage })}
      {autoWashing && <WashNotice wash={room.wash} />}
      {!autoWashing && !liveMessage?.turn && <ActivityIndicator activity={room?.activity} disconnected={room?.disconnected} waiting={room?.state === 'waiting_approval'} />}
      {approvals.map(request => <ApprovalCard key={client.key('approval', selected, request.requestId)} request={{ ...request, title: browserApprovalTitle(request, name) || request.title }} name={name} onAnswer={decision => crew.answerApproval(selected, request.requestId, decision)} disabled={!ready || crew.approvalStream !== selected || room?.disconnected || !room?.approvalsReady} />)}
      <div className="mobile-private-shelf">
        {!follow.atBottom && <div className="jump-latest-dock"><JumpToLatest count={follow.newCount} onJump={follow.jumpToLatest} /></div>}
        <div className="mobile-private-attachments" ref={setAttachmentShelf} />
      </div>
    </div>
    </ChatScrollCommit>
    </OrdinaryConversation.Provider>
    </MessageCopyProvider>
    {renderComposer(follow, attachmentShelf ? content => createPortal(content, attachmentShelf) : undefined, toBottomAfter)}
  </>;
}

// 以某条为中心那一段另起一份：塞进最新那份会被当成接不上丢掉或被裁。看那一段时不记阅读位置。
export default function MobileConversation({ crew, client, selected, connected, draft, onChange, pending, onSend, attachments, onAddFiles, onRemoveAttachment, fileContext, attachmentLocation, onOpenFile, under = false, jump = null, onLeaveJump, find = null }) {
  const room = crew.rooms[selected], agent = crew.agents[selected];
  const messages = conversationMessageTimeline(room?.messages, { agents: crew.agents, sides: crew.sideWindows }, room?.active);
  const name = agent?.displayName || selected;
  const collectedSide = (sideWindowFor(crew.sideWindows, selected)?.side?.collected === true);
  const running = turnRunning(room?.state || agent?.state);
  const mode = useJumpMode(jump);
  const renderRows = (list, { roundActions, liveMessage } = {}) => list.map(message => <ChatMessage key={client.key('message', selected, message.id)} deviceId={client.deviceId} attachmentRevision={client.revision()} windowId={selected} loadAttachment={crew.loadAttachment} activity={message.id === liveMessage?.id ? room?.activity : null} disconnected={room?.disconnected} waiting={room?.state === 'waiting_approval'} loginNeeded={agent?.login?.needed === true}
    roundAction={roundActions?.get(message.id)} roundDisabled={!connected || room?.roundPending || under} onRoundAction={(action, messageId) => crew.changeRound(selected, action, messageId)}
    message={messageIdentity(message, { agents: crew.agents, avatars: crew.avatars, profile: crew.profile, windowId: selected })}
    onOpenLink={openMobileChatLink} fileContext={fileContext} attachmentLocation={attachmentLocation} onOpenFile={onOpenFile} />);
  const leaveAfter = send => async () => {
    const ok = await send();
    if (ok === true) onLeaveJump?.();
    return ok;
  };
  const renderComposer = (follow, renderAttachments, wrapSend) => <>
    {agent?.residence && <p className="mobile-residence-notice">住在{agent.residence.name || '其他设备'}</p>}
    {find ? <FindBar find={find} /> : jump?.archived ? <p className="segment-readonly">这扇窗已归档，只能看，不能发消息。</p>
      : <MobileComposer follow={follow} renderAttachments={renderAttachments} imagesAllowed filesAllowed deviceId={client.deviceId} attachments={attachments} onAddFiles={onAddFiles} onRemoveAttachment={onRemoveAttachment} value={draft} onChange={onChange} onSend={wrapSend(onSend)} onAbort={agent?.residence ? undefined : () => crew.abort(selected)} running={running} pending={pending} connected={connected} name={name} placeholder={collectedSide ? '这只副窗收了，发一句话就叫回来' : undefined} />}
  </>;
  return <section className="mobile-conversation">
    <ConversationNotices mobile liveFeed={crew.liveFeed} name={name} login={agent?.login} modelFailure={agent?.modelFailure} />
    <SearchJumpNotices jump={jump} segment={mode.segment} sessionId={room?.localSessionId} collected={collectedSide} onLatest={onLeaveJump} />
    <JumpFailureCard failure={mode.failure} onDismiss={mode.dismiss} />
    {mode.segment ? <>
      <AroundSegmentView client={client} channel={{ kind: 'window', id: selected }} jump={jump} version={room?.paging?.epoch} toMessages={rows => conversationMessageTimeline(historyMessages(rows, selected), { agents: crew.agents, sides: crew.sideWindows }, null)} latest={messages} className="mobile-messages ordinary-conversation" label="消息记录" current={!!find?.hasHit} onLatest={jump.archived ? null : onLeaveJump} onFailure={mode.fail}>{list => renderRows(list)}</AroundSegmentView>
      {renderComposer(undefined, undefined, leaveAfter)}
    </> : <LatestMessages crew={crew} client={client} selected={selected} connected={connected} under={under} messages={messages} renderRows={renderRows} focus={room?.paging && mode.focus ? { ...mode.focus, current: !!find?.hasHit } : null} onFocusMissing={mode.openSegment} renderComposer={renderComposer} />}
    {find?.listed && <FindList find={find} sessionId={room?.localSessionId} name={name} avatars={{ user: crew.profile?.avatar || avatarFor(null, 'user'), window: crew.avatars[selected] || avatarFor(selected, undefined, name) }} under={under} />}
  </section>;
}
