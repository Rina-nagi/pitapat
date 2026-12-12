import React from 'react';
import IconButton from './IconButton.jsx';
import Tooltip from './Tooltip.jsx';
import Icon from './Icon.jsx';
import ChatMessage from './Conversation.jsx';
import Composer from './Composer.jsx';
import ConversationNotices from './ConversationNotices.jsx';
import ConversationSearchBar from './ConversationSearchBar.jsx';
import DesktopConversationScroll from './DesktopConversationScroll.jsx';
import WashNotice from './WashNotice.jsx';
import ActivityIndicator from './ActivityIndicator.jsx';
import BackgroundTaskWaiting from './BackgroundTaskWaiting.jsx';
import Usage from './Usage.jsx';
import approvalCards, { approvalRequests } from './ApprovalCards.jsx';
import { roundActionMessages, roundsBusy } from './RoundActions.jsx';
import backgroundTaskGroups from './backgroundTaskGroups.js';
import messageTimeline, { conversationMessageTimeline } from './messageTimeline.js';
import { historyMessages } from './historyRows.js';
import { liveRoundMessage } from './mainWindowFlow.js';
import { messageIdentity } from './profileActions.js';
import { supportsAgentCommands } from './commands.js';
import { canLogin } from './loginTransport.js';
import deviceAccess from './linkedDeviceAccess.mjs';
import { OpenWorkspaceSection } from './FlowEvent.jsx';
import { CarryByRelay, carriesByRelay } from './canChooseLoginCarry.js';
import { companionWindowState } from './companionWindowState.js';
import { sideWindowFor } from './sideWindows.js';
import CallLiveCard from './CallLiveCard.jsx';

const identified = (crew, windowId) => message => messageIdentity(message, { agents: crew.agents, avatars: crew.avatars, profile: crew.profile, windowId });

export default function ConversationPage(props) {
  const { client, crew, chat, scope: key, selected, groupFeed, name, agent, room, ready, running, collected, workspace, Board, boardMode } = props;
  const group = !!groupFeed, deviceId = client.deviceId, access = deviceAccess[client.device()?.kind];
  const sides = { agents: crew.agents, sides: crew.sideWindows };
  const feed = groupFeed || {
    channel: { kind: 'window', id: selected },
    messages: boardMode === 'terminal' ? messageTimeline(room?.messages) : conversationMessageTimeline(room?.messages, sides, room?.active),
    fromRows: rows => conversationMessageTimeline(historyMessages(rows, selected), sides, null),
    paging: room?.paging, readOlder: () => crew.readOlder(selected), reportKeep: ids => crew.noteKeep(selected, ids),
  };
  const identify = identified(crew, group ? undefined : selected), messages = feed.messages.map(identify);
  const fileContext = agent && workspace ? { deviceId, workspaceId: workspace.id, workspaceRoot: workspace.workDir, workDir: agent.workDir } : undefined;
  const draft = chat.drafts[key] || '', attachments = chat.attachmentDrafts[key] || [];
  const send = () => chat.send(key, group ? 'group' : selected);
  const sendCommand = text => collected || !text.trim() ? Promise.resolve({ ok: false }) : chat.sendCommand(key, selected, text);
  const commands = agent?.transport === 'local' && agent?.capabilities?.slashCommands === true;
  const approvals = { client, crew, windowId: selected, room, name, ready, title: props.approvalTitle };
  const waking = !group && companionWindowState({ id: selected, workspace, ...sides })?.relay?.waking === true;
  const relay = !group && carriesByRelay(workspace, agent, sideWindowFor(crew.sideWindows, selected));
  const draftProps = { value: draft, onChange: value => chat.setDraft(key, value), pending: chat.pending(key), disabled: !ready || waking, attachments, onAddFiles: incoming => chat.addFiles(key, incoming, crew.attachmentLimits).notice, onRemoveAttachment: id => chat.removeAttachment(key, id) };
  if (!group && boardMode === 'terminal') {
    return <Board key={key} liveFeed={crew.liveFeed} readingPosition={props.readingPosition} onOpenBackgroundTask={props.onOpenBackgroundTask} canRelogin={canLogin(client.device())} onRelogin={props.onRelogin} onListCommands={() => crew.listCommands(selected)} onSendCommand={commands ? sendCommand : undefined} onAbort={() => crew.abort(selected)} running={running} onSendShell={submitted => crew.sendShell(selected, submitted.slice(1)).then(({ ok, error }) => ok
      ? chat.clearDraft(key, submitted)
      : Promise.reject(new Error(error)))} onAbortShell={() => crew.abortShell(selected)} shellSupported={access?.terminal.allowed !== false && client.device()?.capabilities?.includes('agent-shell') === true} active={props.active} name={name} workspace={workspace?.displayName || workspace?.id} agent={agent} room={room} messages={messages} fileContext={fileContext} onOpenFile={props.onOpenFile} version={client.device()?.version} quota={props.quota} onSend={send} {...draftProps}>{approvalCards({ ...approvals, pendingOnly: true })}</Board>;
  }
  const timeline = { ...props, messages, fileContext, approvals };
  return <OpenWorkspaceSection.Provider value={workspace && props.onOpenWorkspaceSection ? section => props.onOpenWorkspaceSection(workspace.id, section) : null}><CarryByRelay.Provider value={relay}><div className="conversation-surface">{!group && <ConversationSearchBar key={key} client={client} windowId={selected} name={name} sessionId={room?.localSessionId} open={props.searchOpen} active={props.searchActive} onOpen={() => props.onSearchOpen(true)} onClose={() => props.onSearchOpen(false)} onJump={props.onSearchJump} />}{!group && <ConversationNotices liveFeed={crew.liveFeed} name={name} login={agent?.login} modelFailure={agent?.modelFailure} canRelogin={canLogin(client.device())} onRelogin={props.onRelogin} />}<DesktopConversationScroll jump={props.jump} onLeaveJump={props.onLeaveJump} client={client} channel={feed.channel} sessionId={room?.localSessionId} collected={collected} toSegmentMessages={rows => feed.fromRows(rows).map(identify)} companion={{ id: selected, workspace, ...sides }} key={`scroll:${key}`} scope={key} group={group} messages={messages} paging={feed.paging} readOlder={feed.readOlder} reportKeep={feed.reportKeep} stickDeps={props.stickDeps} renderComposer={(renderAttachments, wrapSend) => <>{!group && <CallLiveCard bridge={props.bridge} deviceId={deviceId} windowId={selected} onNotice={crew.setNotice} />}<Composer key={key} providers={crew.providers} placeholder={waking ? '正在接续…' : collected ? '这只副窗收了，发一句话就叫回来' : undefined} windowId={selected} agent={group ? null : agent} client={client} bridge={props.bridge} deviceId={deviceId} renderAttachments={renderAttachments} attachmentsAllowed={true} mentionAgents={groupFeed?.mentions} avatars={crew.avatars} runner={group || agent?.transport !== 'local' ? null : agent?.runner} provider={agent?.provider} capabilities={group || agent?.transport !== 'local' ? undefined : agent?.capabilities} launchReady={agent?.launchReady} onSaveSettings={settings => crew.saveSettings(selected, settings)} model={group ? null : agent?.model} effort={group ? null : agent?.effort} onSend={wrapSend ? wrapSend(send) : send} onSendCommand={!group && commands ? sendCommand : undefined} onListCommands={() => crew.listCommands(selected)} commandsSupported={supportsAgentCommands(client.device())} onAbort={() => crew.abort(selected)} running={running} recipient={name} {...draftProps} /></>}>{(visibleMessages, { segment } = {}) => <ConversationTimeline {...timeline} visibleMessages={visibleMessages} segment={segment} />}</DesktopConversationScroll><footer className="conversation-footer"><Usage key={group ? 'group' : selected} quotas={group ? null : crew.quotas} providers={crew.providers} speed={group ? null : room?.speed} onConsumeResetCredit={group || access?.resetCredit.allowed === false ? null : crew.consumeResetCredit} resetCreditTarget={group ? null : crew.resetCreditTarget} resetCreditPending={!group && crew.resetCreditPending} compactions={group ? null : room?.compactions} context={group ? null : room?.context} quota={group ? null : props.quota} /><div className="session-actions"><Tooltip side="above"><IconButton aria-label="新会话" disabled={group || !ready || !agent || props.sessionLocked} onClick={props.onNewSession}><Icon name="plus" size={12} /></IconButton></Tooltip></div></footer></div></CarryByRelay.Provider></OpenWorkspaceSection.Provider>;
}

function ConversationTimeline({ client, crew, selected, groupFeed, agent, room, ready, status, messages, visibleMessages, segment, approvals, emptyChat, washing, fileContext, ...props }) {
  const deviceId = client.deviceId;
  if (groupFeed) return groupFeed.render(visibleMessages);
  const empty = !segment && !messages.length && !approvalRequests(room).length && (emptyChat || <p className="connection-note">开始聊聊吧。</p>);
  const compacting = room?.messages?.some(message => message.compaction?.phase === 'start');
  const liveMessage = !washing && !compacting && liveRoundMessage(messages, room?.active);
  const roundActions = roundActionMessages(messages, room?.rounds, room?.active, roundsBusy(room, status));
  const attachmentLocation = client.device()?.capabilities?.includes('attachment-files') === true ? `upload:${selected}` : undefined;
  return <>{empty}{backgroundTaskGroups(visibleMessages).map(message => <ChatMessage key={client.key('message', selected, message.id)} deviceId={deviceId} attachmentRevision={client.revision()} message={message} roundAction={segment ? undefined : roundActions.get(message.id)} roundDisabled={!ready || room?.roundPending} onRoundAction={(action, messageId) => crew.changeRound(selected, action, messageId)} activity={message.id === liveMessage?.id ? room?.activity : null} disconnected={room?.disconnected} waiting={room?.state === 'waiting_approval'} onOpenBackgroundTask={props.onOpenBackgroundTask} washLocked={agent?.washLocked} loginNeeded={agent?.login?.needed === true} onOpenLink={props.onOpenLink} windowId={selected} loadAttachment={crew.loadAttachment} fileContext={fileContext} attachmentLocation={attachmentLocation} onOpenFile={props.onOpenFile} />)}{!segment && <>{washing && <WashNotice wash={room.wash} />}{!washing && !compacting && !liveMessage?.turn && <ActivityIndicator key={`${selected}:${room?.activity?.id || 'empty'}`} activity={room?.activity} disconnected={room?.disconnected} waiting={room?.state === 'waiting_approval'} />}{approvalCards(approvals)}<BackgroundTaskWaiting key={props.backgroundScope} snapshot={room?.backgroundTasks} disconnected={room?.disconnected} onOpen={props.onOpenBackgroundTask} /></>}</>;
}
