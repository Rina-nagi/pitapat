import React from 'react';
import { createRoot } from 'react-dom/client';
import Inspector from '../src/Inspector.jsx';
import BrowserPanel from '../src/BrowserPanel.jsx';
import useBrowserState from '../src/useBrowserState.js';
import { useBrowserActions } from '../src/browserActions.js';
import BoardPage from '../src/board/BoardPage.jsx';
import ProjectCandidates from '../src/board/ProjectCandidates.jsx';
import AskReplyDialog from '../src/board/AskReplyDialog.jsx';
import { useSubmitEach } from '../src/useSubmit.js';
import ThreadShareDialog from '../src/board/ThreadShareDialog.jsx';
import MobileBoardThread from '../mobile/MobileBoardThread.jsx';
import { agents, asks, detail, noop, projects, recipients, sideWindows, workspaces } from './board-frame-fixture.mjs';
import { threadReads } from './thread-reads-fake.mjs';
import { threePaneStyle } from '../src/threePaneLayout.js';

function LiveBrowserPanel(props) {
  const browser = useBrowserState(props.bridge), actions = useBrowserActions(browser.state.loading);
  return <BrowserPanel {...props} state={browser.state} stateError={browser.error} actions={actions} />;
}

const scene = new URLSearchParams(location.search).get('case');
const browserWidth = scene === 'browser-narrow' ? 360 : scene === 'browser-min' ? 275 : null;
const thread = { ...detail, design_doc: '', next: '先核对两栏里的正文和操作位置。', progress: null, plan: [], orders: [], branches: [], asks: undefined };
const retryLabel = '浏览区没同步，请重新同步。';
const sendError = '没有发出去，请稍后再试。';
const sampleText = '样张：重新确认以后再发。';
const client = { revision: () => 0, device: () => ({ state: 'ready' }) };
let showCount = 0, canSync = false;
const bridge = {
  getBrowserState: async () => ({ url: 'https://example.invalid/', title: '合成网页' }),
  showBrowser: async () => { showCount++; if (!canSync) throw Error(`${retryLabel}\n${'LongBrowserMessage'.repeat(scene === 'browser-min' ? 6 : 8)}`); },
  hideBrowser: async () => {}, setBrowserBounds: async () => {}, navigateBrowser: async () => {}, goBackBrowser: async () => {}, reloadBrowser: async () => {}, stopBrowser: async () => {}, onBrowserState: () => noop,
};
const identity = { agents, sideWindows, workspaces, avatars: {} };
const discovery = { mode: 'local', status: 'ok', candidates: [], skipped: [{ source: 'workspace', reason: 'unreadable' }] };
async function api(route, options) {
  if (route.includes('?discussion=1')) return { discussion_log: [] };
  if (route.startsWith('/api/threads/')) return thread;
  if (route === '/api/projects') return projects;
  const read = threadReads({ maps: Object.fromEntries(projects.map(project => [project.id, { items: [] }])) }, route);
  if (read !== undefined) return read;
  if (route === '/api/orders/meta/states') return { states: [] };
  if (route.startsWith('/api/orders?')) return { orders: [], nextCursor: null };
  if (route === '/api/asks') return { asks: [] };
  if (route === '/api/main-agent') return { workspace: 'desk', window: 'frontend' };
  if (route === '/api/asks/recipients') {
    if (scene === 'reply-recipients') throw Error('名单暂时读不到');
    return { recipients };
  }
  if (options?.method === 'POST' && route.endsWith('/reply')) throw Error(sendError);
  throw Error(`Unexpected fixture route: ${route}`);
}

function Gallery() {
  const replySubmit = useSubmitEach();
  if (scene === 'mobile') return <main className="mobile-shell"><MobileBoardThread api={api} name={thread.name} active tops={new Map()} entry={{ kind: 'thread', name: thread.name }} revision={0} projects={projects} recipients={recipients} undelivered={{}} onReply={noop} crew={{ ...identity, refreshSideWindows: noop }} onOpenMap={noop} onOpenWindow={noop} /></main>;
  if (browserWidth) return <main className="desktop macos side-panel-open" style={{ ...threePaneStyle, '--side-panel-width': `${browserWidth}px` }}><div className="app-layout">
    <aside className="sidebar"><div className="identity">样张工作区</div></aside>
    <div className="side-panel-workspace">
      <div className="conversation-pane" />
      <aside className="side-panel"><div className="side-panel-content"><LiveBrowserPanel bridge={bridge} active {...identity} /></div></aside>
    </div>
  </div></main>;
  const layer = scene === 'thread' ? 'thread' : scene === 'queue' ? 'queued' : 'active';
  return <main className="desktop macos inspector-open" style={threePaneStyle}><div className="app-layout">
    <aside className="sidebar"><div className="identity">样张工作区</div><div>项目与线程</div></aside>
    <div className="side-panel-workspace"><div className="conversation-pane">
      {scene === 'browser' ? <LiveBrowserPanel bridge={bridge} active {...identity} />
        : scene === 'candidate' ? <div className="board-page"><ProjectCandidates discovery={discovery} hasProjects={false} workspaces={workspaces} onAdd={noop} /></div>
        : <BoardPage api={api} active route={{ layer, name: thread.name }} onRoute={noop} sideWindowWorkspaces={[]} refreshSideWindows={noop} onOpenWindow={noop} onNotice={noop} onShowWorkspace={noop} orders={[]} {...identity} />}
    </div></div>
    <Inspector api={api} open orders={[]} connected client={client} onClose={noop} refreshOrders={noop} onOpenBoard={noop} {...identity} />
    {scene.startsWith('reply') && <AskReplyDialog api={api} ask={asks[0]} submit={replySubmit} projectName={projects[0].name} onClose={noop} />}
    {scene === 'share' && <ThreadShareDialog thread={thread} client={client} {...identity} connected onSend={async () => { throw Error(sendError); }} onClose={noop} />}
  </div></main>;
}

window.boardStatusSample = { storage: [localStorage.length, sessionStorage.length], retryLabel, sendError, sampleText, showCount: () => showCount, allowSync: () => { canSync = true; } };
createRoot(document.getElementById('root')).render(<Gallery />);
