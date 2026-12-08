import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import MobileConversation from '../mobile/MobileConversation.jsx';
import { MobileCrewGroup, MobileHomeGroup } from '../mobile/MobileGroups.jsx';
import { writeRemembered, rememberKey } from '../src/scrollFollow.js';

const query = new URLSearchParams(location.search);
const scene = query.get('scene');
const client = { deviceId: 'fixture', revision: () => 0, key: (...parts) => parts.join(':') };
const storageKey = rememberKey(client.deviceId, scene === 'private' ? 'one' : scene === 'group' ? 'crew' : 'home');
localStorage.removeItem(storageKey);
const rowId = n => scene === 'home' ? String(n) : n;
const message = n => ({ id: 'm' + n, rowId: n, homeMessageId: String(n), role: n % 5 === 4 ? 'user' : 'assistant', windowId: 'one', sender: 'sample', displayName: '示例窗口', text: '第 ' + n + ' 段：核对正在看的位置。\n\n这是**同一段消息**，用真实排版检查折行。', content: '第 ' + n + ' 条家里群消息，用来核对阅读位置。', date: new Date(1700000000000 + n * 1000).toISOString(), time: new Date(1700000000000 + n * 1000).toISOString(), attachments: [] });

function Fixture() {
  const [messages, setMessages] = useState(() => {
    const rows = Array.from({ length: Number(query.get('n') || 700) }, (_, n) => message(n + 1));
    if (scene === 'home' && query.has('system')) rows[650] = { ...rows[650], system: true, content: '第651条系统通知\n' + '系统通知详细内容\n'.repeat(65) };
    return rows;
  });
  const [mounted, setMounted] = useState(true);
  const [generation, setGeneration] = useState(0);
  const [reads, setReads] = useState(0);
  const readOlder = () => setReads(value => value + 1);
  const crew = { agents: { one: { displayName: '示例窗口', state: 'idle' } }, avatars: {}, profile: { name: '示例用户' }, rooms: { one: { messages, approvals: {}, paging: { older: 'older' } } }, group: messages, groupPaging: { older: 'older' }, readOlder, readOlderGroup: readOlder, noteKeep() {}, noteKeepGroup() {}, transport: 'ready', loadAttachment: async () => new Blob(), meetingRequests: [], meetingRequestsReady: true };
  const group = { kind: 'external', enabled: true, connected: true, messages, outbox: [], members: ['示例窗口'], name: '家里的群', paging: { older: 'older' }, loadOlder: readOlder, noteKeep() {}, setDraft() {}, send() {}, retry() {}, draft: '' };
  const shared = { crew, client, connected: true, draft: '', onChange() {}, onSend: async () => true, pending: false, attachments: [], onAddFiles() {}, onRemoveAttachment() {}, fileContext: { deviceId: client.deviceId } };
  window.fixture = {
    reads, messages, storageKey,
    push: (count = 1) => setMessages(rows => [...rows, ...Array.from({ length: count }, (_, n) => message(rows.at(-1).rowId + n + 1))]),
    hide: () => setMounted(false),
    show: () => { setGeneration(value => value + 1); setMounted(true); },
    remember: id => writeRemembered(storageKey, { id: rowId(id), off: -12, bottom: false, last: rowId(messages.at(-1).rowId), seg: 0 }),
  };
  const content = scene === 'private' ? <MobileConversation {...shared} selected="one" /> : scene === 'group' ? <MobileCrewGroup {...shared} name="工单群" /> : <MobileHomeGroup group={group} sideWindows={[]} client={client} />;
  return <main className="mobile-shell"><header className="mobile-header"><div className="mobile-heading"><strong>{scene === 'private' ? '示例窗口' : scene === 'group' ? '工单群' : '家里的群'}</strong></div></header>{mounted && <React.Fragment key={generation}>{content}</React.Fragment>}</main>;
}

createRoot(document.getElementById('root')).render(<Fixture />);
