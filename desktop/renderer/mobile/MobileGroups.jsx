import React from 'react';
import Button from '../src/Button.jsx';
import { ErrorState } from '../src/StatusMessage.jsx';
import GroupConversation from '../src/GroupConversation.jsx';
import HomeGroup from '../src/HomeGroup.jsx';
import MeetingRoom from '../src/MeetingRoom.jsx';
import MeetingList from '../src/MeetingList.jsx';
import { meetingRoster } from '../src/meetingRoomView.js';
import { messageIdentity } from '../src/profileActions.js';
import { useChatScrollFollow, useReadPosition, rememberKey } from '../src/scrollFollow.js';
import { ChatScrollCommit } from '../src/scrollFollowGeometry.js';
import OlderEdge from '../src/OlderEdge.jsx';
import JumpToLatest from '../src/JumpToLatest.jsx';
import MessageCopyProvider from '../src/MessageCopyProvider.jsx';
import MobileComposer from './MobileComposer.jsx';
import { groupRowMessages } from '../src/groupMessages.js';
import AroundSegmentView from '../src/AroundSegmentView.jsx';
import SearchJumpNotices, { JumpFailureCard } from '../src/SearchJumpNotices.jsx';
import useSearchHitFocus from '../src/useSearchHitFocus.js';
import useJumpMode from '../src/useJumpMode.js';

export default function MobileGroups({ name, nameError, connected, meetingRequests = [], homeGroup, meetings, onSelect }) {
  const pending = meetingRequests.filter(request => request.status === 'pending').length;
  return <section className="mobile-groups"><h2>群</h2>
    {nameError && <ErrorState>{nameError}</ErrorState>}
    <div className="mobile-contact-card"><Button variant="ghost" className="mobile-group-row" onClick={() => onSelect('crew')}><strong>{name}</strong><small>这台电脑上 Pitapat 自己的群</small><span>{connected ? '连着' : '没连上'}{pending > 0 && ` · 会议待批准 ${pending}`}</span></Button>
    {homeGroup.enabled && <Button variant="ghost" className="mobile-group-row" onClick={() => onSelect('home')}><strong>{homeGroup.name}</strong><small>经家里的桥看到的</small><span>{homeGroup.connected ? '连着' : '没连上'}{homeGroup.unread > 0 && ` · 未读 ${homeGroup.unread}`}</span></Button>}</div>
    <MeetingList meeting={meetings} selected={null} onSelect={id => onSelect(`meeting:${id}`)} />
  </section>;
}

function CrewGroupLatest({ crew, client, connected, messages, under, focus, onFocusMissing, renderGroup, renderComposer }) {
  // 工单群的消息不认「谁发的」（落库没有设备/凭据字段，⛔ 按内容猜）：翻着时新出现的都数，
  // 她从别的设备发的自然算进去；本机发送没有乐观行，回声要么在返回前到（先 +1，返回成功被清零），
  // 要么在之后到（已在底下，不计）。已知小口子：发成后、回声到之前她又翻上去，回声会算 1 条。
  const follow = useChatScrollFollow({ items: messages, stickDeps: [crew.meetingRequests, connected], anchorSelector: '[data-chat-message-id]' });
  const position = useReadPosition({ follow, messages, windowed: true, storageKey: rememberKey(client.deviceId, 'crew'), under, paging: crew.groupPaging, readOlder: () => crew.readOlderGroup(), reportKeep: ids => crew.noteKeepGroup(ids) });
  useSearchHitFocus(follow, position.messages, focus, onFocusMissing);
  return <>
    <MessageCopyProvider key={`${client.deviceId}:crew`} scrollRef={follow.scrollRef} enabled onProcessLayout={follow.onProcessLayout}>
    <ChatScrollCommit capture={follow.captureBeforeLayout}>
    <div ref={follow.scrollRef} className="mobile-messages" role="log" aria-label="工单群消息" onLoad={follow.onMediaLoad} {...position.scrollHandlers}>
      {messages.length > 0 && <OlderEdge paging={position.paging} onRetry={position.retryOlder} />}
      {renderGroup(position.messages)}
    </div>
    </ChatScrollCommit>
    </MessageCopyProvider>
    {!follow.atBottom && <div className="jump-latest-dock"><JumpToLatest count={follow.newCount} onJump={follow.jumpToLatest} /></div>}
    {renderComposer(follow)}
  </>;
}

export function MobileCrewGroup({ name, crew, client, connected, draft, onChange, onSend, pending, attachments, onAddFiles, onRemoveAttachment, fileContext, attachmentLocation, onOpenFile, under = false, jump = null, onLeaveJump }) {
  const identify = message => messageIdentity(message, { agents: crew.agents, avatars: crew.avatars, profile: crew.profile });
  const messages = crew.group.map(identify);
  const mode = useJumpMode(jump);
  const renderGroup = list => <GroupConversation deviceId={client.deviceId} attachmentRevision={client.revision()} messages={list} loadAttachment={crew.loadAttachment} meetingRequests={crew.meetingRequests} agents={crew.agents} avatars={crew.avatars} onAnswerMeeting={crew.answerMeeting} meetingRequestsReady={connected && crew.meetingRequestsReady} fileContext={fileContext} attachmentLocation={attachmentLocation} onOpenFile={onOpenFile} />;
  const renderComposer = follow => {
    const handleSend = async () => {
      const ok = await onSend();
      if (ok === true) { follow?.resetToBottom(); onLeaveJump?.(); }
      return ok;
    };
    return <MobileComposer follow={follow} deviceId={client.deviceId} name={name} value={draft} onChange={onChange} onSend={handleSend} pending={pending} connected={connected} attachments={attachments} onAddFiles={onAddFiles} onRemoveAttachment={onRemoveAttachment} mentionAgents={meetingRoster(crew.agents, crew.sideWindows)} mentionReady={crew.agentsReady} avatars={crew.avatars} />;
  };
  return <section className="mobile-conversation">
    <SearchJumpNotices jump={jump} segment={mode.segment} group onLatest={onLeaveJump} />
    <JumpFailureCard failure={mode.failure} onDismiss={mode.dismiss} />
    {mode.segment ? <>
      <AroundSegmentView client={client} channel={{ kind: 'group' }} jump={jump} version={crew.groupPaging?.epoch} toMessages={rows => groupRowMessages(rows).map(identify)} latest={messages} group className="mobile-messages" label="工单群消息" onLatest={onLeaveJump} onFailure={mode.fail}>{renderGroup}</AroundSegmentView>
      {renderComposer(undefined)}
    </> : <CrewGroupLatest crew={crew} client={client} connected={connected} messages={messages} under={under} focus={crew.groupPaging ? mode.focus : null} onFocusMissing={mode.openSegment} renderGroup={renderGroup} renderComposer={renderComposer} />}
  </section>;
}

function HomeComposer({ deviceId, value, onChange, onSend, disabled, recipient, placeholder, mentionAgents, follow }) {
  return <MobileComposer follow={follow} deviceId={deviceId} name={recipient} value={value} onChange={onChange} onSend={onSend} disabled={disabled} connected={!disabled} placeholder={placeholder} mentionAgents={mentionAgents} mentionInitials imagesAllowed={false} />;
}

export function MobileHomeGroup({ group, sideWindows, client, fileContext, onOpenFile, under = false }) {
  return <HomeGroup group={group} sideWindows={sideWindows} client={client} active ComposerComponent={HomeComposer} fileContext={fileContext} onOpenFile={onOpenFile} mobile under={under} />;
}

function MeetingComposer({ deviceId, value, onChange, onSend, pending, disabled, recipient, placeholder, mentionAgents, avatars, follow }) {
  return <MobileComposer follow={follow} deviceId={deviceId} name={recipient} value={value} onChange={onChange} onSend={onSend} pending={pending} disabled={disabled} connected={!disabled} placeholder={placeholder} mentionAgents={mentionAgents} avatars={avatars} imagesAllowed={false} filesAllowed={false} />;
}

export function MobileMeetingRoom(props) {
  return <MeetingRoom {...props} mobile ComposerComponent={MeetingComposer} />;
}
