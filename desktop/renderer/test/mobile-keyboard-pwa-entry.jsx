import React, { useEffect, useReducer } from 'react';
import { createRoot } from 'react-dom/client';
import { subscribeMobileViewport } from '../mobile/mobileViewport.js';
import MobileConversation from '../mobile/MobileConversation.jsx';
import { MobileCrewGroup, MobileHomeGroup, MobileMeetingRoom } from '../mobile/MobileGroups.jsx';
import '../src/theme.css';
import '../src/typography.css';
import '../src/conversation.css';
import '../src/message-selection.css';
import '../src/image-viewer.css';
import '../src/files.css';
import '../src/document.css';
import '../src/side-panel.css';
import '../src/approval.css';
import '../src/meeting-approval.css';
import '../mobile/page-transition.css';
import '../src/home-group.css';
import '../src/meeting-room.css';
import '../src/inspector.css';
import '../mobile/mobile.css';
import '../mobile/mobile-conversation.css';
import '../mobile/mobile-window.css';
import '../mobile/mobile-groups.css';
import '../mobile/mobile-dashboard.css';
import '../mobile/mobile-board.css';
import '../mobile/mobile-controls.css';
import '../mobile/mobile-files.css';

const avatar = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="18" fill="#ead9c3"/></svg>');
const scene = location.hash.slice(1) || 'chat';
const listeners = new Set();
const emit = () => listeners.forEach(fn => fn());

const longMessages = Array.from({ length: 24 }, (_, index) => ({
  id: `m-${index}`,
  role: index % 2 ? 'user' : 'assistant',
  sender: index % 2 ? '你' : '示例鼠',
  senderType: index % 2 ? 'user' : 'agent',
  text: `第 ${index + 1} 条测试消息，用来把聊天区域铺满一屏以上并检验贴底和翻旧消息。`,
  date: `2026-11-28T00:00:${String(index).padStart(2, '0')}.000Z`,
}));

const state = {
  page: scene,
  draft: '',
  attachments: [],
  messages: longMessages,
  homeDraft: '',
  meetingDraft: '',
};

const samplePngBytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAGQAAABkCAIAAAD/gAIDAAAAtklEQVR4nO3QQQkAIADAQPvXMoUVTGEFPzKEgwUYN/aaumzkBx8FCxasPFiwYOXBggUrDxYsWHmwYMHKgwULVh4sWLDyYMGClQcLFqw8WLBg5cGCBSsPFixYebBgwcqDBQtWHixYsPJgwYKVBwsWrDxYsGDlwYIFKw8WLFh5sGDByoMFC1YeLFiw8mDBgpUHCxasPFiwYOXBggUrDxYsWHmwYMHKgwULVh4sWLDyYMGClQcL1psOSSmYH9goYg8AAAAASUVORK5CYII='), ch => ch.charCodeAt(0));

window.pwaProbe = {
  state,
  set: patch => { Object.assign(state, patch); emit(); },
  makeAttachments: () => [
    { id: 'i1', file: new File([samplePngBytes], '预览图.png', { type: 'image/png' }) },
    { id: 'f1', file: new File(['hello'], '长文件名一.txt', { type: 'text/plain' }) },
  ],
};

const client = {
  deviceId: 'fixture',
  revision: () => 1,
  key: (...parts) => parts.join(':'),
  api: async () => ({}),
};

function Host() {
  const [, force] = useReducer(n => n + 1, 0);
  useEffect(() => {
    const fn = () => force();
    listeners.add(fn);
    const unsub = subscribeMobileViewport();
    return () => { unsub(); listeners.delete(fn); };
  }, []);

  const crew = {
    agents: { one: { displayName: '示例鼠', state: 'idle' } },
    rooms: { one: { state: 'idle', messages: state.messages, disconnected: false, approvalsReady: true } },
    avatars: { one: avatar },
    profile: { name: '你', avatar },
    transport: 'ready',
    approvalStream: 'one',
    group: state.messages.map(m => ({ ...m, from: m.sender, body: m.text })),
    agentsReady: true,
    meetingRequests: [],
    meetingRequestsReady: true,
    readOlder() {},
    noteKeep() {},
    answerApproval() {},
    abort: async () => {},
  };

  const homeGroup = {
    id: 'home-1',
    name: '家里群',
    kind: 'home',
    enabled: true,
    connected: true,
    messages: state.messages.map((m, i) => ({ id: m.id, homeMessageId: i + 1, sender: m.sender, displayName: m.sender, content: m.text, time: m.date, attachments: [] })),
    outbox: [],
    members: ['示例鼠'],
    draft: state.homeDraft,
    setDraft: homeDraft => window.pwaProbe.set({ homeDraft }),
    send: async () => true,
    retry: async () => true,
    paging: { hasMore: false, loading: false },
    loadOlder() {},
    noteKeep() {},
  };

  const meeting = {
    room: { id: 'meet-1', topic: '键盘验收会议', status: 'active', members: ['one'], activeSpeaker: null },
    messages: state.messages.map((m, i) => ({ id: m.id, seq: i + 1, sender: m.role === 'user' ? 'user' : 'one', from: m.role === 'user' ? 'user' : 'one', kind: m.role === 'user' ? 'user' : 'agent', body: m.text, text: m.text, content: m.text, createdAt: m.date, ts: m.date })),
    connected: true,
    pending: false,
    draft: state.meetingDraft,
    setDraft: meetingDraft => window.pwaProbe.set({ meetingDraft }),
    send: async () => true,
    pause: async () => {},
    close: async () => {},
    clearError() {},
    paging: { hasMore: false, loading: false },
    readOlder() {},
    reportKeep() {},
  };

  const common = {
    client,
    connected: true,
    draft: state.draft,
    onChange: draft => window.pwaProbe.set({ draft }),
    onSend: async () => { window.sends = (window.sends || 0) + 1; return true; },
    pending: false,
    attachments: state.attachments,
    onAddFiles: () => '',
    onRemoveAttachment: id => window.pwaProbe.set({ attachments: state.attachments.filter(a => a.id !== id) }),
  };

  if (state.page === 'chrome') {
    return <>
      <main className="mobile-shell">
        <div className="mobile-reply-actions"><button type="button">取消</button><button type="button">发送</button></div>
        <div className="mobile-file-page"><header className="mobile-file-header"><strong>文档</strong></header></div>
      </main>
      <div className="mobile-welcome"><h1>欢迎</h1></div>
    </>;
  }

  return <main className="mobile-shell">
    <header className="mobile-header"><strong>{state.page}</strong></header>
    {state.page === 'chat' && <MobileConversation {...common} crew={crew} selected="one" />}
    {state.page === 'crew' && <MobileCrewGroup {...common} crew={crew} name="工单群" />}
    {state.page === 'home' && <MobileHomeGroup group={homeGroup} sideWindows={{}} client={client} />}
    {state.page === 'meeting' && <MobileMeetingRoom meeting={meeting} roster={crew.agents} avatars={crew.avatars} profile={crew.profile} client={client} />}
  </main>;
}

createRoot(document.getElementById('app')).render(<Host />);
