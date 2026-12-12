import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import BoardPage from '../src/board/BoardPage.jsx';
import InspectorThreads from '../src/board/InspectorThreads.jsx';
import MobileDashboard from '../mobile/MobileDashboard.jsx';
import { useSubmitEach } from '../src/useSubmit.js';
import { createAskReplyDraft } from '../src/board/useAskReply.js';
import { api as baseApi, noop, projects, asks, detail, agents, workspaces } from './board-frame-fixture.mjs';
const boardKept = { tops: new WeakMap(), maps: new WeakMap() };

const query = new URLSearchParams(location.search), kind = query.get('case'), mobile = query.get('platform') === 'mobile';
let pending = asks.slice(0, 2).map((ask, index) => ({ ...ask, asker: { window: 'frontend', name: '前端鼠' },
  ...(['narrow', 'long'].includes(kind) ? { asker: { window: 'frontend', name: '前端鼠' + '名'.repeat(57) }, text: 'ExtremelyLongQuestionName'.repeat(8) } : {}),
  ...(kind === 'legacy' ? {} : { can_dismiss: true }), ...(index ? { state: 'replied', reply: { to: 'frontend', cc: [], text: '先保留，等这一轮看完。' } } : {}) }));
window.askSample = { posts: [], hold: false };
async function api(route, options) {
  if (options?.method === 'POST' && /^\/api\/asks\//.test(route)) {
    window.askSample.posts.push({ route, body: options.body });
    if (kind === 'sending' || window.askSample.hold) return new Promise(() => {});
    if (kind === 'error') throw Object.assign(Error('后台暂时没有递出去，请再试一次'), { status: 503 });
    const id = decodeURIComponent(route.split('/')[3]);
    if (route.endsWith('/dismiss')) pending = pending.filter(ask => ask.id !== id);
    else pending = pending.map(ask => ask.id === id ? { ...ask, state: 'replied', reply: options.body } : ask);
    return { undelivered: route.endsWith('/reply') ? ['planner'] : [] };
  }
  if (route === '/api/orders') return [];
  if (route === '/api/projects') return projects;
  if (route === '/api/asks') return { asks: pending };
  if (route.startsWith('/api/threads/')) return { ...detail, asks: pending };
  return baseApi(route, options);
}

function Gallery() {
  const [route, setRoute] = useState({ layer: kind === 'thread' ? 'thread' : 'pending', name: detail.name });
  const [tab, setTab] = useState('pending'), [boardAsk, setAsk] = useState(null), [boardTop, setTop] = useState(null);
  const [boardData, setBoardData] = useState({ revision: 0, undelivered: {}, drafts: new Map() });
  const replySubmit = useSubmitEach();
  const onDraftChange = (id, update) => setBoardData(current => {
    const drafts = new Map(current.drafts), draft = drafts.get(id) || createAskReplyDraft();
    drafts.set(id, typeof update === 'function' ? update(draft) : update);
    return { ...current, drafts };
  });
  const refresh = () => setBoardData(current => ({ ...current, revision: current.revision + 1 }));
  const onSent = (ask, missed) => {
    setAsk(null);
    setBoardData(current => ({ ...current, revision: current.revision + 1, undelivered: { ...current.undelivered, [ask.id]: missed } }));
  };
  let content;
  if (mobile) content = <MobileDashboard view="work" active boardKept={boardKept} client={{ api }} crew={{ agents, workspaces }} connected boardTop={boardTop} boardAsk={boardAsk} boardTab={tab} onBoardTab={setTab} boardData={boardData} onOpenThread={name => setTop({ kind: 'thread', name })} onReply={setAsk} onDraftChange={onDraftChange} replySubmit={replySubmit} onBack={() => setAsk(null)} onSent={onSent} onConflict={refresh} />;
  else if (kind === 'inspector') content = <aside style={{ width: 360, height: '100%' }}><InspectorThreads api={api} agents={agents} workspaces={workspaces} sideWindows={[]} avatars={{}} onOpenBoard={noop} /></aside>;
  else content = <div className="conversation-pane" style={{ width: kind === 'narrow' ? 370 : '100%', height: '100%', minHeight: 0 }}><BoardPage api={api} active route={route} onRoute={setRoute} workspaces={workspaces} agents={agents} sideWindows={[]} queued={[]} sideWindowWorkspaces={[]} refreshSideWindows={noop} onOpenWindow={noop} onNotice={noop} onShowWorkspace={noop} orders={[]} isLocal /></div>;
  return <main className={mobile ? 'mobile-shell' : ''} style={{ height: '100dvh', padding: mobile || kind === 'narrow' ? 0 : 24, display: 'flex', flexDirection: 'column', overflow: 'auto' }}>{content}</main>;
}
createRoot(document.getElementById('root')).render(<Gallery />);
