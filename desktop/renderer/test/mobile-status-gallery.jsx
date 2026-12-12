import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import MobileBoard from '../mobile/MobileBoard.jsx';
import MobileAskReply from '../mobile/MobileAskReply.jsx';
import MobileComposer from '../mobile/MobileComposer.jsx';
import MobileConversation from '../mobile/MobileConversation.jsx';
import MobileCrewHeader from '../mobile/MobileCrewHeader.jsx';
import MobileGroups from '../mobile/MobileGroups.jsx';
import MobilePhoneOffer from '../mobile/MobilePhoneOffer.jsx';
import MobilePush from '../mobile/MobilePush.jsx';
import MobileRecentFiles from '../mobile/MobileRecentFiles.jsx';
import MobileWelcome from '../mobile/MobileWelcome.jsx';
import MobileWindows from '../mobile/MobileWindows.jsx';
import ChatMessage from '../src/Conversation.jsx';
import DesktopConversationScroll from '../src/DesktopConversationScroll.jsx';
import MeetingRoom from '../src/MeetingRoom.jsx';
import { createAskReplyDraft } from '../src/board/useAskReply.js';
import { useSubmitEach } from '../src/useSubmit.js';
import { threePaneStyle } from '../src/threePaneLayout.js';
const boardKept = { tops: new WeakMap(), maps: new WeakMap() };

const scene = new URLSearchParams(location.search).get('scene');
const [page, mode] = scene.split(':');
const noop = () => {};
const wait = () => new Promise(noop);
const fail = text => { throw Error(text); };
const name = '整理示例', recipient = { id: 'mouse', name: '示例鼠' };
const ask = { id: 'EXAMPLE', text: '这条线的第三项可以开始了吗？', thread: name, asked_by: recipient.id };
const detail = { name, status: 'discussing', goal: '核对状态式样。', asks: [], log: [] };
const action = '暂时没有递出去，保留这段回复再试一次。';
const retry = () => { window.sample.retries++; };

async function boardApi(route, options) {
  if (route === '/api/asks/recipients') {
    if (page === 'reply' && mode === 'loading') return wait();
    if (page === 'reply' && mode === 'error') return fail('读不到收件人');
    return { recipients: mode === 'send' ? [recipient, { id: 'other', name: '另一扇窗' }] : [recipient] };
  }
  if (options?.method === 'POST') { window.sample.posts++; return fail(action); }
  if (route === '/api/projects') return [];
  if (route.startsWith('/api/orders')) return [{ id: 'EX-42', title: '整理待查看样张', status: 'submitted', assignee: 'mouse', delivery_flow: { review: { who: 'user' } } }];
  if (route.startsWith('/api/threads/')) {
    if (mode === 'asks-error') return { ...detail, asks: null, log: [{ date: '2026-06-01', who: '示例鼠', what: '已核对布局。' }] };
    if (mode === 'asks-empty') return { ...detail, log: [{ date: '2026-06-01', who: '示例鼠', what: '已核对布局。' }] };
    if (mode === 'log-empty') return { ...detail, asks: [ask] };
  }
  window.sample.reads++;
  if (mode === 'loading') return wait();
  if (mode === 'offline') return fail('家里连不上');
  if (mode === 'error') return fail('读取未成功');
  if (route === '/api/asks') return { asks: [] };
  if (route.startsWith('/api/threads?counts=')) return { counts: [] };
  if (route.startsWith('/api/threads?')) return { threads: [], nextCursor: null };
  return [];
}

function Reply() {
  const [draft, setDraft] = useState(() => ({ ...createAskReplyDraft(), text: mode === 'send' ? '第三项可以开始了。' : '' }));
  return <MobileAskReply active api={boardApi} ask={ask} draft={draft} setDraft={setDraft} submit={useSubmitEach()} onBack={noop} />;
}

function ComposerScene() {
  const [value, onChange] = useState('');
  const interrupt = mode === 'error';
  return <div className="mobile-conversation"><div className="mobile-messages" /><MobileComposer value={value} onChange={onChange} connected name={recipient.name} running={interrupt} onAbort={async () => fail('未能打断，请重试。')} imagesAllowed={false} mentionAgents={interrupt ? undefined : { mouse: { displayName: recipient.name } }} mentionReady={mode !== 'loading'} /></div>;
}

const row = { id: 'row-1', rowId: 1, role: 'user', text: '这是仍留在原处的第一条消息。', date: '2026-06-01T00:00:00Z' };
const paging = { older: 'page-1', reading: mode === 'reading', failed: mode === 'failed' };
const client = { deviceId: 'home', key: (...parts) => parts.join(':'), revision: () => 1 };
const crew = { agents: { mouse: { displayName: recipient.name } }, avatars: {}, profile: { name: '你' }, transport: 'ready', readOlder: retry, noteKeep: noop };

function MobileChat() {
  const hasHistory = page === 'edge-mobile';
  return <MobileConversation crew={{ ...crew, rooms: { mouse: { messages: hasHistory ? [row] : [], paging: hasHistory ? paging : null } } }} client={client} selected="mouse" connected={mode !== 'offline'} draft="" onChange={noop} attachments={[]} />;
}

function DesktopChat() {
  return <div className="conversation-surface"><DesktopConversationScroll scope="sample" messages={[row]} paging={paging} readOlder={retry}>{rows => rows.map(message => <ChatMessage key={message.id} message={{ ...message, name: '你' }} deviceId={client.deviceId} />)}</DesktopConversationScroll></div>;
}

function DesktopMeeting() {
  const meeting = { room: { id: 'room', topic: '示例会议', members: ['mouse'], status: 'open' }, connected: true, historyLoaded: true, messages: [{ ...row, content: row.text, ts: row.date }], paging, readOlder: retry, draft: '', setDraft: noop };
  return <MeetingRoom meeting={meeting} roster={crew.agents} avatars={crew.avatars} profile={crew.profile} client={client} />;
}

const pushApi = async () => mode === 'loading' ? wait() : fail('读不到推送');

function PushScene() {
  return <section className="mobile-page"><MobilePush client={{ ...client, subscribe: () => noop, api: pushApi }} connected /></section>;
}

function MobileScene() {
  const submit = useSubmitEach();
  switch (page) {
    case 'pending': case 'threads': case 'thread':
      return <MobileBoard active api={boardApi} kept={boardKept} top={page === 'thread' ? { kind: 'thread', name } : null} tab={page} submit={submit} undelivered={{}} crew={{ ...crew, workspaces: [] }} />;
    case 'reply': return <Reply />;
    case 'mention': case 'composer': return <ComposerScene />;
    case 'groups': return <div className="mobile-page"><MobileGroups name="工单群" nameError="群名称没能保存，等下再试。" connected homeGroup={{}} meetings={{ connected: true, listLoaded: true, meetings: [{ id: 'demo', topic: '示例会议', status: 'open', members: ['mouse'] }] }} onSelect={noop} /></div>;
    case 'members': return <header className="mobile-header"><MobileCrewHeader name="工单群" crew={{ agents: {}, rooms: {} }} connected onBack={noop} /></header>;
    case 'windows': return <div className="mobile-page"><MobileWindows crew={{ agents: {}, rooms: {}, workspaces: [], avatars: {} }} connected title="示例电脑" /></div>;
    case 'recent': return <MobileRecentFiles files={[]} onDismiss={noop} />;
    case 'offer': return <MobilePhoneOffer offer={{ id: 'new', deviceName: '示例电脑' }} source={{ connectOffer: async () => fail('暂时联系不上家'), dismissOffer: noop }} />;
    case 'push': return <PushScene />;
    case 'chat': case 'edge-mobile': return <MobileChat />;
    default: throw Error(`未知样张 ${page}`);
  }
}

window.sample = { storage: [sessionStorage.length, localStorage.length], retries: 0, posts: 0, reads: 0 };
if (page === 'push') {
  Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
  Object.defineProperty(navigator, 'serviceWorker', { value: {}, configurable: true });
  window.PushManager = function PushManager() {};
  window.Notification = { permission: 'default' };
}
const desktop = page === 'edge-private' || page === 'edge-meeting';
createRoot(document.getElementById('root')).render(page === 'welcome' ? <MobileWelcome onPair={noop} session={{ phase: 'welcome', standalone: true, message: '配对没成功，检查链接后再试。' }} />
  : desktop ? <main className="desktop" style={threePaneStyle}><div className="app-layout"><aside className="sidebar" aria-hidden="true" /><div className="side-panel-workspace"><div className="conversation-pane">{page === 'edge-private' ? <DesktopChat /> : <DesktopMeeting />}</div></div></div></main>
  : <main className="mobile-shell"><div className="mnav-stage"><div className="mnav-page mnav-current"><MobileScene /></div></div></main>);
