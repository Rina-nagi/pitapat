import React, { useReducer } from 'react';
import { createRoot } from 'react-dom/client';
import MobileConversation from '../mobile/MobileConversation.jsx';
import { MobileCrewGroup, MobileHomeGroup } from '../mobile/MobileGroups.jsx';
import HomeGroup from '../src/HomeGroup.jsx';
import BoardOutput from '../src/BoardOutput.jsx';
import TerminalBoard from '../src/TerminalBoard.jsx';
import ChatMessage from '../src/Conversation.jsx';
import MessageCopyProvider from '../src/MessageCopyProvider.jsx';
import { roundActionMessages } from '../src/RoundActions.jsx';
import ImageViewer from '../src/ImageViewer.jsx';
import Dialog from '../src/Dialog.jsx';

const scene = location.hash.slice(1) || 'conv';
import { date, plain, steps, body, initial, homeMessages } from './message-interaction-data.mjs';
let state = { messages: initial, home: homeMessages, modal: false, selected: 'one' }, force;
if (scene === 'motion-running') state.messages = initial.map(m => m.id === 'process' ? { ...m, phase: 'streaming', turn: { ...m.turn, items: m.turn.items.map(i => i.id === 'step-5' ? { ...i, status: 'running' } : i) } } : m);
window.fixture = { set(patch) { state = { ...state, ...patch }; force(); }, initial, steps, body, get: () => state, clicks: [], clipboard: [], clipboardMode: 'ok', touches: [], actions: [] };
Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { async writeText(text) { window.fixture.clipboard.push(text); if (window.fixture.clipboardMode === 'fail') throw new DOMException('拒绝', 'NotAllowedError'); } } });
window.open = (...args) => window.fixture.clicks.push(args);
window.fixture.layoutEvents = [];
const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
Object.defineProperty(Element.prototype, 'scrollTop', { ...scrollTop, set(value) { if (window.fixture.traceScroll && this.matches('.mobile-messages')) window.fixture.layoutEvents.push({ type: 'write-scrollTop', value, at: performance.now(), stack: new Error().stack }); scrollTop.set.call(this, value); } });
for (const type of ['scroll', 'focusin']) document.addEventListener(type, event => window.fixture.layoutEvents.push({ type, target: event.target.className, at: performance.now() }), true);
for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) document.addEventListener(type, event => window.fixture.touches.push({ type, trusted: event.isTrusted }), true);
const client = { deviceId: 'fixture', revision: () => 1, key: (...parts) => parts.join(':') };
const fileContext = { deviceId: 'fixture', workspaceId: 'desk', workspaceRoot: '/workspace', workDir: '/workspace' };
const onOpenFile = target => window.fixture.clicks.push(target);
const loadAttachment = async () => (await fetch('./photo.png')).blob();
function Host() {
  [, force] = useReducer(n => n + 1, 0);
  const crew = { agents: { one: { displayName: '样张鼠', state: 'idle' }, two: { displayName: '另一窗', state: 'idle' } }, rooms: { one: { messages: state.messages, approvalsReady: true, approvals: scene === 'conv' && !state.samples ? { fixture: { requestId: 'fixture', tool: 'Read', title: '读取样张文件', input: {} } } : undefined }, two: { messages: [plain('other-room', '另一窗的原话')], approvalsReady: true } }, profile: { name: '样张用户' }, avatars: {}, transport: 'ready', approvalStream: 'one', loadAttachment, answerApproval() {}, group: state.messages, meetingRequests: scene === 'crew' && !state.samples ? [{ id: 'fixture-meeting', requester: 'one', members: ['one'], topic: '样张会议', status: 'pending', createdAt: date }] : [], meetingRequestsReady: true, agentsReady: true, readOlder() {}, readOlderGroup() {}, noteKeep() {}, noteKeepGroup() {} };
  crew.rooms.one.rounds = state.rounds;
  crew.rooms.one.roundPending = state.roundPending;
  crew.changeRound = (id, action, messageId) => action === 'check'
    ? Promise.resolve(state.rounds.find(round => round.messageId === messageId))
    : window.fixture.actions.push([id, action, messageId]);
  const props = { name: '样张群', crew, client, connected: true, draft: '', onChange() {}, onSend() {}, pending: false, attachments: [], onAddFiles() {}, onRemoveAttachment() {}, fileContext, onOpenFile };
  const home = { name: '样张家群', enabled: true, connected: true, messages: state.home, outbox: [], members: ['家里鼠'], draft: '', setDraft() {}, send() {}, retry() {} };
  const mobile = !['desktop', 'home-desktop'].includes(scene);
  return <main className={mobile ? 'mobile-shell' : ''}>
    {scene === 'crew' ? <MobileCrewGroup {...props} /> : scene === 'home' ? <MobileHomeGroup group={home} client={client} /> : scene === 'home-desktop' ? <HomeGroup group={home} client={client} active /> : scene === 'board' ? <BoardOutput text={'读取路径 `/workspace/note.md`\n第二行'} expansion={{ revision: 0, expanded: false }} pathMode="quoted" fileContext={fileContext} onOpenFile={onOpenFile} /> : scene === 'terminal' ? <TerminalBoard messages={state.messages} value="" onChange={() => {}} name="样张鼠" mobile fileContext={fileContext} onOpenFile={onOpenFile} /> : scene === 'desktop' ? <MessageCopyProvider enabled><ChatMessage message={state.messages.at(-1)} roundAction={roundActionMessages(state.messages, state.rounds).get(state.messages.at(-1)?.id)} roundDisabled={state.roundPending} onRoundAction={(action, messageId) => crew.changeRound('one', action, messageId)} onOpenLink={window.open} /></MessageCopyProvider> : <MobileConversation key={client.key('window', state.selected)} {...props} selected={state.selected} />}
    {state.modal === 'dialog' ? <Dialog title="样张弹窗" onCloseRequest={() => window.fixture.set({ modal: false })}>弹窗正文</Dialog> : state.modal && <ImageViewer modal url="./photo.png" name="样张" onClose={() => window.fixture.set({ modal: false })} />}
  </main>;
}
createRoot(document.getElementById('app')).render(<Host />);
