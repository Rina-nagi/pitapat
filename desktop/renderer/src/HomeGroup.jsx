import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EmptyState, ErrorState } from './StatusMessage.jsx';
import Composer from './Composer.jsx';
import HomeGroupMessage from './HomeGroupMessage.jsx';
import JumpToLatest from './JumpToLatest.jsx';
import OlderEdge from './OlderEdge.jsx';
import MessageCopyProvider from './MessageCopyProvider.jsx';
import { useChatScrollFollow, useReadPosition, rememberKey } from './scrollFollow.js';
import { ChatScrollCommit } from './scrollFollowGeometry.js';
import { messageTime } from './timeText.js';
import { readAttachmentLimits, takeAttachmentFiles } from './attachmentLimits.js';
import { encodeAttachment } from './attachmentEncode.js';
import { createConversationSelectionReader } from './conversationSelectionReader.js';
import { useSubmit } from './useSubmit.js';
import { JumpFailureCard } from './SearchJumpNotices.jsx';

export default function HomeGroup({ group, sideWindows, client, active, ComposerComponent = Composer, fileContext, onOpenFile, mobile = false, under = false, jump = null, onLeaveJump }) {
  const [attachments, setAttachments] = useState([]);
  const [limits, setLimits] = useState(null);
  const { pending: sending, error: notice, run } = useSubmit({ errorText: failure => failure?.message || '附件读取失败，请重新选择。' });
  useEffect(() => {
    if (group.kind !== 'mousecrew') return;
    const reader = createConversationSelectionReader(client, () => readAttachmentLimits(client));
    void reader.start(({ selection, data }) => { if (selection === client) setLimits(data); });
    return reader.dispose;
  }, [client, group.kind]);
  const addFiles = incoming => {
    const result = takeAttachmentFiles(attachments.length, incoming, limits);
    setAttachments(current => [...current, ...result.files.map(file => ({ id: crypto.randomUUID(), file }))]);
    return result.notice;
  };
  const messages = [...group.messages, ...group.outbox];
  const outboxIds = new Set(group.outbox.map(message => message.id));
  // 「这台设备发出去的」按 clientMessageId 认：outbox 行登记过的，服务端回声（同 clientMessageId、
  // 新 id 进 messages）不复数。她从别的设备发的 clientMessageId 这里没见过，照数新消息。
  // 渲染期登记只是幂等的 Set.add，要赶在钩子的布局效果前面。
  const sentOwn = useRef(new Set());
  for (const message of group.outbox) sentOwn.current.add(message.clientMessageId);
  const follow = useChatScrollFollow({ items: messages, ownOf: message => outboxIds.has(message.id) || !!(message.clientMessageId && sentOwn.current.has(message.clientMessageId)), stickDeps: [group.connected], anchorSelector: '[data-chat-message-id]' });
  const copyScope = `${client.deviceId}:home`;
  useLayoutEffect(() => { if (!mobile && active) follow.resetToBottom(); }, [mobile, active]);
  const position = useReadPosition({ follow, messages, rowIdOf: message => message.homeMessageId, storageKey: mobile ? rememberKey(client.deviceId, 'home') : null, under, paging: group.paging, readOlder: () => group.loadOlder(), reportKeep: ids => group.noteKeep?.(ids), missing: 'bottom', windowed: true });
  const handleSend = async () => {
    if (group.kind !== 'mousecrew') {
      const result = group.send();
      if (result !== false) follow.resetToBottom();
      return result;
    }
    return run(async () => group.send(await Promise.all(attachments.map(encodeAttachment))), { onSuccess: sent => {
      if (sent !== false) { setAttachments([]); follow.resetToBottom(); }
    } });
  };
  if (!group.enabled) return <p className="connection-note">这台设备没有配置家里的群。</p>;
  const members = Object.fromEntries([
    ...(group.roster || []).map(entry => [entry.id, { displayName: entry.name, workspace: entry.mouse,
      ...(entry.kind === 'side' ? { side: { collected: entry.collected } } : {}) }]),
    ...group.members.map(name => [name, { displayName: name }]),
  ]);
  return <section className="conversation-surface home-group" aria-label="家里的群">
    {!group.connected && <p className="home-disconnected" role="status">连不上家（{messageTime(group.disconnectedAt) ?? '时间未知'} 起）。消息停在这一刻，连回来会自己补上。</p>}
    {jump?.hit && <JumpFailureCard failure="home-group" onDismiss={onLeaveJump} />}
    <MessageCopyProvider key={copyScope} scrollRef={follow.scrollRef} enabled={mobile && group.enabled} onProcessLayout={follow.onProcessLayout}>
    <ChatScrollCommit capture={follow.captureBeforeLayout}>
    <div className="home-messages" ref={follow.scrollRef} role="log" aria-label="家里的群消息" onLoad={follow.onMediaLoad} {...position.scrollHandlers}>
      {group.messages.length > 0 && <OlderEdge paging={position.paging} onRetry={position.retryOlder} />}
      {!group.messages.length && !group.outbox.length && <EmptyState>这里还没有消息。</EmptyState>}
      {position.messages.map(message => <HomeGroupMessage key={message.id} message={message} sideWindows={sideWindows} client={client} connected={group.connected} onRetry={group.retry} onResize={follow.stickIfFollowing} fileContext={fileContext} onOpenFile={onOpenFile} />)}
    </div>
    </ChatScrollCommit>
    </MessageCopyProvider>
    {mobile && !follow.atBottom && <div className="jump-latest-dock"><JumpToLatest count={follow.newCount} onJump={follow.jumpToLatest} /></div>}
    <ComposerComponent client={client} deviceId={client.deviceId} value={group.draft} onChange={group.setDraft} onSend={handleSend} disabled={!group.connected} pending={sending} recipient={group.name} placeholder={group.connected ? `发到${group.name}，@ 谁就叫谁` : '连上家以后才能发'} mentionAgents={members} follow={follow} {...(group.kind === 'mousecrew' ? { attachmentsAllowed: true, attachments, onAddFiles: addFiles, onRemoveAttachment: id => setAttachments(current => current.filter(item => item.id !== id)) } : {})} />
    {notice && <ErrorState>{notice}</ErrorState>}
  </section>;
}
