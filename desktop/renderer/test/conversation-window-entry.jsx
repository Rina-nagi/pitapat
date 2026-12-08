import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import DesktopConversationScroll from '../src/DesktopConversationScroll.jsx';
import ChatMessage from '../src/Conversation.jsx';
import GroupConversation from '../src/GroupConversation.jsx';
import HomeGroup from '../src/HomeGroup.jsx';
import backgroundTaskGroups from '../src/backgroundTaskGroups.js';
import { writeRemembered } from '../src/scrollFollow.js';
import { mergeLatest } from '../src/pagedHistory.js';

const query = new URLSearchParams(location.hash.slice(1));
const scene = query.get('scene') || 'desktop-private';
const client = { deviceId: 'fixture', revision: () => 0, key: (...parts) => parts.join(':'), readHomeAttachment: path => loadAttachment(null, { path }) };
const message = n => ({ id: 'm' + n, rowId: n, homeMessageId: n, role: n % 2 ? 'assistant' : 'user', name: '示例窗口', displayName: '示例窗口', sender: 'sample', text: '第 ' + n + ' 段：核对正在看的位置。\n\n这是**同一段消息**，带一点内容供真实排版折行。', content: '第 ' + n + ' 条家里群消息，用来核对阅读位置。', date: new Date(1700000000000 + n * 1000).toISOString(), time: new Date(1700000000000 + n * 1000).toISOString(), attachments: [] });
const initial = Array.from({ length: Number(query.get('n') || 700) }, (_, n) => message(n + 1));
const pendingPictures = new Map();
const loadAttachment = async (_id, attachment) => new Promise(resolve => pendingPictures.set(attachment.path, async () => resolve(await (await fetch('./photo.png')).blob())));
const scope = 'fixture-' + initial.length;
const key = 'dread:' + scope;
const saved = query.get('saved');
if (saved) localStorage.setItem(key, JSON.stringify({ id: Number(saved), off: -12, bottom: false, last: initial.length }));

function Fixture() {
  const [messages, setMessages] = useState(initial);
  const [mounted, setMounted] = useState(true);
  const [generation, setGeneration] = useState(0);
  const [reads, setReads] = useState(0);
  const kept = useRef([]);
  const noteKeep = ids => { kept.current = ids; };
  const readOlder = () => {
    setReads(value => value + 1);
    setMessages(rows => [...Array.from({ length: 50 }, (_, n) => message(rows[0].rowId - 50 + n)), ...rows]);
  };
  window.fixture = {
    reads,
    messages,
    refresh: () => setMessages(rows => mergeLatest({ rows, older: 'before-1', segments: [{ firstId: 1, olderAfter: 'before-1' }, { firstId: 801, olderAfter: 'before-801' }] }, [...rows.slice(801), message(1001)], 'before-802', row => row.rowId, new Set(kept.current)).rows),
    remove: ids => setMessages(rows => rows.filter(row => !ids.includes(row.id))),
    push: (count = 1) => setMessages(rows => [...rows, ...Array.from({ length: count }, (_, n) => message((rows.at(-1)?.rowId || 0) + n + 1))]),
    image: id => setMessages(rows => rows.map(row => row.rowId === id ? { ...row, attachments: [{ path: 'photo-' + id, url: 'photo-' + id, name: 'photo.png', type: 'image/png', size: 100 }] } : row)),
    release: id => pendingPictures.get('photo-' + id)?.(),
    pictureWaiting: id => pendingPictures.has('photo-' + id),
    hide: () => setMounted(false),
    show: () => { setGeneration(value => value + 1); setMounted(true); },
    remember: (id, bottom = false) => writeRemembered(key, { id, off: -12, bottom, last: messages.at(-1)?.rowId }),
    forget: () => localStorage.clear(),
  };
  const crew = { agents: { one: { displayName: '示例窗口', state: 'idle' } }, avatars: {}, profile: { name: '示例用户' }, rooms: { one: { messages, paging: { older: 'older' } } }, group: messages, groupPaging: { older: 'older' }, readOlder, readOlderGroup: readOlder, noteKeep() {}, noteKeepGroup() {}, transport: 'ready', loadAttachment, meetingRequests: [], meetingRequestsReady: true };
  const home = { kind: 'external', enabled: true, connected: true, messages, outbox: [], members: [], name: '家里的群', paging: { older: 'older' }, loadOlder: readOlder, setDraft() {}, send() {}, retry() {}, draft: '' };
  let content;
  if (scene === 'desktop-home') content = <HomeGroup client={client} group={home} />;
  else content = <section className="conversation-surface"><DesktopConversationScroll scope={scope} group={scene.endsWith('group')} messages={messages} paging={{ older: 'older' }} readOlder={readOlder} reportKeep={noteKeep}>{rows => scene.endsWith('group') ? <GroupConversation messages={rows} agents={crew.agents} avatars={{}} /> : backgroundTaskGroups(rows).map(row => <ChatMessage key={row.id} message={row} loadAttachment={loadAttachment} />)}</DesktopConversationScroll></section>;
  return <main style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>{mounted && <React.Fragment key={generation}>{content}</React.Fragment>}</main>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
