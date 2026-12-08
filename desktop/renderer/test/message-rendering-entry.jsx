import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import ChatMessage from '../src/Conversation.jsx';
import DesktopConversationScroll from '../src/DesktopConversationScroll.jsx';
import GroupConversation from '../src/GroupConversation.jsx';
import HomeGroup from '../src/HomeGroup.jsx';
import backgroundTaskGroups from '../src/backgroundTaskGroups.js';
import { conversationMessageTimeline } from '../src/messageTimeline.js';
import { messageIdentity } from '../src/profileActions.js';
import { activityForEvent } from '../src/messages.js';
import { groupHistoryMessages } from '../src/groupMessages.js';
import { OrdinaryConversation } from '../src/ordinaryConversation.js';
import { roundEnd } from '../src/RoundActions.jsx';

const scene = new URLSearchParams(location.hash.slice(1)).get('scene');
const date = n => new Date(1700000000000 + n * 1000).toISOString();
const activity = activityForEvent({ id: 'one', state: 'busy', messages: [] }, { type: 'activity', phase: 'waiting_model' }, 1700000700000);
const rows = Array.from({ length: 700 }, (_, i) => ({ id: 'm' + (i + 1), rowId: i + 1, homeMessageId: i + 1, role: 'assistant', windowId: 'one', name: '示例窗口', sender: 'one', displayName: '示例窗口', text: '第 ' + (i + 1) + ' 条旧消息', content: '第 ' + (i + 1) + ' 条旧消息', date: date(i + 1), time: date(i + 1), phase: 'done', attachments: [] }));
rows[654] = { ...rows[654], role: 'user', interjection: 'pending' };
rows[669] = { ...rows[669], text: '可以撤回的旧回复' };
rows[674] = { ...rows[674], turn: { id: 'old-turn', startedAt: date(675), durationMs: 5000, items: [{ id: 'old-text', type: 'text', text: '旧轮的前半段', startedAt: date(675) }, { id: 'old-tool', type: 'tool', name: 'bash', status: 'done', input: 'pwd', output: 'ok', startedAt: date(678) }, { id: 'old-tail', type: 'text', text: '旧轮的后半段', startedAt: date(680) }] } };
rows[676] = { ...rows[676], role: 'system', washResult: { phase: 'skipped', text: '洗窗稍后再试' } };
rows[679] = { ...rows[679], text: '旧文件 `/tmp/report.md`，相对文件 `docs/sample.md`，以及[普通链接](https://example.org/)', content: '旧文件 `/tmp/report.md`，相对文件 `docs/sample.md`' };
rows[684] = { ...rows[684], role: 'system', backgroundTask: { action: 'finished', taskId: 'completed-task', runId: 'run-1', status: 'completed', description: '旧后台任务' } };
for (const i of [687, 688]) rows[i] = { ...rows[i], role: 'system', backgroundTask: { action: 'started', taskId: 'task-' + i, runId: 'run-' + i, description: '并在一起的后台任务' } };
rows[689] = { ...rows[689], attachments: [{ name: 'report.md', type: 'text/markdown', size: 7, path: '/uploads/report.md', url: '/uploads/report.md' }] };
rows[690] = { ...rows[690], attachments: [{ name: 'photo.png', type: 'image/png', size: 100, path: '/uploads/photo.png', url: '/uploads/photo.png' }] };
rows[698] = { ...rows[698], delivery: 'failed', error: '连接暂时断开', clientMessageId: 'failed-home-send' };
rows[699] = { ...rows[699], phase: 'streaming', text: '正在出字', content: '正在出字', turn: { id: 'live-turn', startedAt: date(700), items: [{ id: 'live-text', type: 'text', text: '正在出字', startedAt: date(700) }, { id: 'live-tool', type: 'tool', name: 'bash', status: 'running', output: '直播', startedAt: date(701) }] } };
if (scene === 'group') {
  const [card] = groupHistoryMessages([{ id: 697, role: 'system', ts: date(697), metadata: { type: 'order_card' }, content: JSON.stringify({ type: 'order_card', order_id: 'DEMO-001', title: '旧工单卡片', to_status: 'in_progress', from_status: 'assigned', assignee: '示例窗口', comment: '已经接单' }) }]);
  rows[696] = { ...card, id: 'm697', rowId: 697 };
}
const client = { deviceId: 'fixture', revision: () => 0, key: (...parts) => parts.join(':'), readHomeAttachment: async () => (await fetch('./photo.png')).blob() };
window.renderCounts = {};
window.callbackHits = [];
window.attachmentReads = 0;

function Fixture() {
  const [messages, setMessages] = useState(rows);
  const [version, setVersion] = useState(1);
  const [options, setOptions] = useState({ attachmentRevision: 0, roundDisabled: false, washLocked: false, loginNeeded: false, connected: true, disconnected: false, waiting: false, workDir: '/workspace/first', roundMessageId: 'round-v1' });
  const hit = (kind, value) => window.callbackHits.push({ kind, value, version });
  const fileContext = { deviceId: 'fixture', workspaceId: 'one', workspaceRoot: '/workspace', workDir: options.workDir };
  const onOpenFile = target => hit('file', target);
  const loadAttachment = async () => { window.attachmentReads++; return (await fetch('./photo.png')).blob(); };
  window.fixture = {
    version,
    patch: update => setOptions(current => ({ ...current, ...update })),
    callbacks: () => setVersion(current => current + 1),
    change: (id, update) => setMessages(current => current.map(message => message.id === id ? { ...message, ...update } : message)),
    advance: mode => setMessages(current => current.map((message, index) => index !== current.length - 1 ? message : { ...message, ...(mode === 'text' ? { text: message.text + '，继续', content: message.content + '，继续' } : {}), turn: { ...message.turn, items: message.turn.items.map(item => mode === 'text' && item.type === 'text' ? { ...item, text: item.text + '，继续' } : mode === 'tick' && item.type === 'tool' ? { ...item, output: item.output + '，继续' } : item) } })),
  };
  const agents = { one: { displayName: '示例窗口' } };
  const identity = { agents, avatars: {}, profile: { name: '示例用户' }, windowId: 'one' };
  const projected = conversationMessageTimeline(messages, null, 'm700').map(message => messageIdentity(message, identity));
  const groupMessages = messages.map(message => messageIdentity(message, identity));
  const home = { kind: 'external', enabled: true, connected: options.connected, disconnectedAt: date(700), messages, outbox: [], members: [], name: '家里的群', draft: '', setDraft() {}, send() {}, retry: id => hit('retry', id) };
  const content = scene === 'home' ? <HomeGroup client={client} group={home} fileContext={fileContext} onOpenFile={onOpenFile} sideWindows={[]} /> : <section className="conversation-surface"><DesktopConversationScroll scope={'render-' + scene} group={scene === 'group'} messages={scene === 'group' ? groupMessages : projected}>{visible => scene === 'group'
    ? <GroupConversation messages={visible} agents={agents} avatars={{}} deviceId="fixture" attachmentRevision={options.attachmentRevision} loadAttachment={loadAttachment} fileContext={fileContext} attachmentLocation="upload:group" onOpenFile={onOpenFile} />
    : backgroundTaskGroups(visible).map(message => <ChatMessage key={message.id} deviceId="fixture" message={message} attachmentRevision={options.attachmentRevision} loadAttachment={loadAttachment} windowId="one" fileContext={fileContext} attachmentLocation="upload:one" onOpenFile={onOpenFile} onOpenLink={url => hit('link', url)} onOpenBackgroundTask={event => hit('background', event.taskId)} roundAction={message.id === 'm670' ? { round: { messageId: options.roundMessageId, after: 1 }, end: roundEnd(message) } : undefined} roundDisabled={options.roundDisabled} onRoundAction={(action, id) => hit('round', { action, id })} washLocked={options.washLocked} loginNeeded={options.loginNeeded} disconnected={options.disconnected} waiting={options.waiting} activity={message.id === 'm700' ? { ...activity } : null} />)}</DesktopConversationScroll></section>;
  return <OrdinaryConversation.Provider value={scene === 'private'}><main style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>{content}</main></OrdinaryConversation.Provider>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
