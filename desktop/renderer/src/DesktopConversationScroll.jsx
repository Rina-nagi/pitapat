import React, { useRef } from 'react';
import { createPortal } from 'react-dom';
import { useChatScrollFollow, useReadPosition } from './scrollFollow.js';
import { ChatScrollCommit } from './scrollFollowGeometry.js';
import { useScrollPortalTarget } from './scrollPortalTarget.js';
import MessageCopyProvider from './MessageCopyProvider.jsx';
import JumpToLatest from './JumpToLatest.jsx';
import OlderEdge from './OlderEdge.jsx';
import { OrdinaryConversation } from './ordinaryConversation.js';
import useSearchHitFocus from './useSearchHitFocus.js';
import useJumpMode from './useJumpMode.js';
import CompanionDormantNotice from './CompanionDormantNotice.jsx';
import AroundSegmentView from './AroundSegmentView.jsx';
import SearchJumpNotices, { JumpFailureCard } from './SearchJumpNotices.jsx';

function LatestScroll({ scope, group, messages, paging, readOlder, reportKeep, stickDeps, renderComposer, companion, focus, onFocusMissing, children }) {
  const sentOwn = useRef(new Set());
  for (const message of messages) if (message.optimistic && message.clientMessageId) sentOwn.current.add(message.clientMessageId);
  const follow = useChatScrollFollow({
    group,
    items: messages,
    ownOf: message => !!(message.clientMessageId && sentOwn.current.has(message.clientMessageId)),
    stickDeps,
    anchorSelector: '[data-chat-message-id]',
  });
  const wrapSend = onSend => async () => {
    const ok = await onSend();
    if (ok === true) follow.resetToBottom();
    return ok;
  };
  const [attachmentShelf, setAttachmentShelf] = useScrollPortalTarget(follow);
  const position = useReadPosition({ follow, messages, storageKey: group ? `dread:${scope}` : null, paging, readOlder, reportKeep, windowed: true });
  useSearchHitFocus(follow, position.messages, focus, onFocusMissing);
  const jump = !follow.atBottom && <div className="jump-latest-dock"><JumpToLatest count={follow.newCount} onJump={follow.jumpToLatest} /></div>;
  return <>
    <MessageCopyProvider enabled={!group} scrollRef={follow.scrollRef} onProcessLayout={follow.onProcessLayout}>
      <OrdinaryConversation.Provider value={!group}>
        <ChatScrollCommit capture={follow.captureBeforeLayout}>
          <div ref={follow.scrollRef} className={`conversation-content${group ? '' : ' ordinary-conversation'}`} aria-label="Messages" role="log" {...position.scrollHandlers} onLoad={follow.onMediaLoad}>
            {messages.length > 0 && <OlderEdge paging={position.paging} onRetry={position.retryOlder} />}
            {children(position.messages)}
            {!group && <CompanionDormantNotice companion={companion} />}
            {!group && <div className="desktop-private-shelf">{jump}<div className="desktop-private-attachments" ref={setAttachmentShelf} /></div>}
          </div>
        </ChatScrollCommit>
      </OrdinaryConversation.Provider>
    </MessageCopyProvider>
    {group && jump}
    {renderComposer?.(group ? undefined : content => attachmentShelf && createPortal(content, attachmentShelf), wrapSend)}
  </>;
}

export default function DesktopConversationScroll({ jump, client, channel, toSegmentMessages, sessionId, collected, onLeaveJump, ...props }) {
  const mode = useJumpMode(jump);
  const readOnly = jump?.archived ? () => <p className="segment-readonly">这扇窗已归档，只能看，不能发消息。</p> : null;
  const notices = <SearchJumpNotices jump={jump} segment={mode.segment} group={props.group} sessionId={sessionId} collected={collected} onLatest={onLeaveJump} />;
  if (mode.segment) {
    const leaveAfterSend = onSend => async () => {
      const ok = await onSend();
      if (ok === true) onLeaveJump();
      return ok;
    };
    return <>{notices}
      <AroundSegmentView client={client} channel={channel} jump={jump} version={props.paging?.epoch} toMessages={toSegmentMessages} latest={props.messages} group={props.group} onLatest={jump.archived ? null : onLeaveJump} onFailure={mode.fail}>{props.children}</AroundSegmentView>
      {readOnly ? readOnly() : props.renderComposer?.(undefined, leaveAfterSend)}
    </>;
  }
  return <>{notices}<JumpFailureCard failure={mode.failure} onDismiss={mode.dismiss} /><LatestScroll {...props} renderComposer={readOnly ?? props.renderComposer} focus={props.paging ? mode.focus : null} onFocusMissing={mode.openSegment} /></>;
}
