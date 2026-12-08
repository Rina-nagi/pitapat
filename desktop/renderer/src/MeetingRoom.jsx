import React, { useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import Composer from './Composer.jsx';
import MeetingMessages from './MeetingMessages.jsx';
import MeetingCloseDialog from './MeetingCloseDialog.jsx';
import MeetingMembers from './MeetingMembers.jsx';
import JumpToLatest from './JumpToLatest.jsx';
import { useChatScrollFollow, useReadPosition } from './scrollFollow.js';
import { ChatScrollCommit } from './scrollFollowGeometry.js';
import OlderEdge from './OlderEdge.jsx';
import { meetingMessages } from './meetingMessages.js';
import { fileTarget } from './messagePath.js';
import { meetingMemberName, meetingRoomView } from './meetingRoomView.js';
import AroundSegmentView from './AroundSegmentView.jsx';
import SearchJumpNotices, { JumpFailureCard } from './SearchJumpNotices.jsx';
import useSearchHitFocus from './useSearchHitFocus.js';
import useJumpMode from './useJumpMode.js';

export default function MeetingRoom({ meeting, roster, avatars, profile, client, fileContext, onOpenFile, onOpenLink, mobile = false, ComposerComponent = Composer, jump = null, onLeaveJump }) {
  const [dialog, setDialog] = useState(null);
  const room = meeting.room;
  const messages = meetingMessages(meeting.messages, roster, avatars, profile);
  const follow = useChatScrollFollow({ items: messages, stickDeps: [meeting.connected, room?.status, room?.closing], anchorSelector: '[data-chat-message-id]' });
  const position = useReadPosition({ follow, messages, paging: meeting.paging, readOlder: meeting.readOlder, reportKeep: meeting.reportKeep, windowed: true });
  const mode = useJumpMode(jump);
  useSearchHitFocus(follow, position.messages, room && meeting.historyLoaded ? mode.focus : null, mode.openSegment);
  if (!room) return <section className="meeting-room">{meeting.historyError ? <ErrorState>会议没读到</ErrorState> : meeting.listError ? <ErrorState>会议列表没读到</ErrorState> : meeting.historyLoaded && meeting.listLoaded ? <EmptyState>没找到这个会议</EmptyState> : <LoadingState>正在读会议…</LoadingState>}{(meeting.historyError || meeting.listError) && <Button disabled={!meeting.connected || (meeting.historyError ? meeting.historyReading : meeting.listReading)} onClick={meeting.historyError ? meeting.readHistory : meeting.readList}>重试</Button>}</section>;
  const view = meetingRoomView(room, roster, meeting.connected, mobile);
  const members = Object.fromEntries(room.members.map(id => [id, { ...roster[id], displayName: meetingMemberName(id, roster) }]));
  const open = kind => { meeting.clearError(); setDialog(kind); };
  const send = async () => { const ok = await meeting.send(); if (ok) { follow.resetToBottom(); onLeaveJump?.(); } return ok; };
  const archiveTarget = room.archiveFile && fileTarget(room.archiveFile, { deviceId: client.deviceId });
  const renderMessages = list => <MeetingMessages messages={list} deviceId={client.deviceId} fileContext={fileContext} onOpenFile={onOpenFile} onOpenLink={onOpenLink} />;
  const archive = archiveTarget ? { ...archiveTarget, name: room.archiveFile.split(/[\\/]/).pop() } : null;
  return <section className={`meeting-room${mobile ? ' meeting-mobile' : ''}`} aria-label={room.topic}>
    <header className="meeting-room-heading"><div><h2>{room.topic}</h2><span className="meeting-note">{view.status}</span></div><div className="meeting-room-actions"><Button size="compact" variant="ghost" disabled={!meeting.connected} onClick={() => open('members')}>成员 {room.members.length}</Button><Button size="compact" disabled={!view.canPause || !!meeting.pending} onClick={() => meeting.pause()}>停一下</Button><Button size="compact" disabled={!view.canClose || !!meeting.pending} onClick={() => open('close')}>结束</Button></div></header>
    {meeting.connected ? <p className="meeting-status" role="status">{view.detail}</p> : <div className="meeting-status"><ErrorState>{view.detail}</ErrorState></div>}
    {meeting.listError && <ErrorState>会议列表没读到 · 上次读到的状态 <Button size="compact" disabled={!meeting.connected || meeting.listReading} onClick={meeting.readList}>重试</Button></ErrorState>}
    <SearchJumpNotices jump={jump} segment={mode.segment} group onLatest={onLeaveJump} />
    <JumpFailureCard failure={mode.failure} onDismiss={mode.dismiss} />
    {mode.segment ? <AroundSegmentView client={client} channel={{ kind: 'meeting', id: room.id }} jump={jump} version={meeting.paging?.epoch} toMessages={rows => meetingMessages(rows, roster, avatars, profile)} latest={messages} group className={`meeting-messages${mobile ? ' mobile-messages' : ''}`} label="会议消息" onLatest={onLeaveJump} onFailure={mode.fail}>{renderMessages}</AroundSegmentView> : <>
    <ChatScrollCommit capture={follow.captureBeforeLayout}>
    <div className={`meeting-messages${mobile ? ' mobile-messages' : ''}`} ref={follow.scrollRef} role="log" aria-label="会议消息" tabIndex={0} {...position.scrollHandlers} onLoad={follow.onMediaLoad}>
      <OlderEdge paging={meeting.historyLoaded ? position.paging : null} onRetry={position.retryOlder} />
      {meeting.historyError && <ErrorState>消息没读到{meeting.historyLoaded ? ' · 上次读到的消息留在下面' : ''} <Button size="compact" disabled={!meeting.connected || meeting.historyReading} onClick={meeting.readHistory}>重试</Button></ErrorState>}
      {!meeting.historyLoaded && !meeting.historyError && <LoadingState>正在读消息…</LoadingState>}
      {meeting.historyLoaded && !meeting.historyError && !messages.length && <EmptyState>这里还没有消息，说一句就开始。</EmptyState>}
      {renderMessages(position.messages)}
      {room.status === 'ended' && !room.closing && <section className="meeting-conclusion"><p className="meeting-system">本轮会议已结束</p><h3>会议纪要</h3><p className="meeting-conclusion-text">{room.conclusion || '这次没有留下纪要。'}</p>{archive && <><p className="meeting-archive-path">{room.archiveFile}</p><Button onClick={() => onOpenFile(archive)}>打开会议记录</Button></>}</section>}
    </div>
    </ChatScrollCommit>
    {!follow.atBottom && <div className="jump-latest-dock"><JumpToLatest count={follow.newCount} onJump={follow.jumpToLatest} /></div>}
    </>}
    {!dialog && meeting.actionError && <ErrorState>{meeting.actionError}</ErrorState>}
    {meeting.pending === 'chat' && <div className="meeting-status"><LoadingState>发送中…</LoadingState></div>}
    <ComposerComponent client={client} deviceId={client.deviceId} value={meeting.draft} onChange={meeting.setDraft} onSend={send} pending={!!meeting.pending} disabled={!meeting.connected || !room.members.length} recipient={room.topic} placeholder={view.placeholder} mentionAgents={members} avatars={avatars} follow={follow} />
    {dialog === 'close' && <MeetingCloseDialog meeting={meeting} roster={roster} onClose={() => { meeting.clearError(); setDialog(null); }} />}
    {dialog === 'members' && <MeetingMembers meeting={meeting} roster={roster} readOnly={mobile} onClose={() => setDialog(null)} />}
  </section>;
}
