// 右侧栏「线程」页签（从 Inspector.jsx 拆出成自己的文件）。
// 桌面：施工中 / 待拍板 / 讨论中 / 项目；预览可跳整页，讨论话题可分享给窗口。
// 待拍板每件带「回复」（和整页同一个弹窗组件）；件数从 /api/asks 读，读不到说「读不到」。
// 手机使用 MobileBoard，不引这里。
import React, { useEffect, useState } from 'react';
import { useSubmitEach } from '../useSubmit.js';
import Icon from '../Icon.jsx';
import { windowIdentity } from '../projectSidebarData.js';
import IconButton from '../IconButton.jsx';
import { EmptyState, ErrorState, LoadingState } from '../StatusMessage.jsx';
import { ShareNetworkIcon } from '@phosphor-icons/react/dist/csr/ShareNetwork';
import ThreadShareDialog from './ThreadShareDialog.jsx';
import { percent, projectCard, pendingOverview } from './board-data.js';
import { pendingRecipients, readBoardRecipients, useBoardPoll, useBoardRead, useBoardReader } from './board-read-store.js';
import { readCounts, readRoots } from './board-page-reads.js';
import PageMore from './PageMore.jsx';
import { usePolledPages } from './threadPages.js';
import { askedAgo } from './asked-ago.js';
import { askWindowIds, askWindowName, askAuthorName } from './ask-names.js';
import Button from '../Button.jsx';
import TabList from '../TabList.jsx';
import useAskActions, { useAskSent } from './useAskActions.js';
import AskReplyDialog from './AskReplyDialog.jsx';
import { threadAwaitingFinish, threadStatusClass } from './thread-words.js';
import Tooltip from '../Tooltip.jsx';
import { useKnownSides } from '../sideDirectory.js';

function miniProjectCard({ card, onOpen }) {
  const pct = card.hasMap ? percent(card.progress) : null;
  return <article key={card.project.id} className="mini-project-card">
    <div><h3>{card.project.name || card.project.id}</h3></div>
    {pct !== null && <span className="progress"><i style={{ width: `${pct}%` }} /></span>}
    <div className="project-metrics">
      <span><strong>{card.lineCount}</strong>条线</span>
      {card.pendingState === 'loading'
        ? <span className="muted">待拍板读取中</span>
        : card.pendingState === 'failed'
          ? <span><strong>！</strong>待拍板读不到</span>
          : <span><strong>{card.pendingItems}</strong>待拍板</span>}
      {card.mapFailed
        ? <span><strong>！</strong>地图读不到</span>
        : pct !== null ? <span><strong>{pct}%</strong>项目进度</span> : <span><strong>—</strong>还没地图</span>}
    </div>
    {onOpen && <Button variant="link" size="compact" className="board-back" onClick={onOpen}><Icon name="sidebar" size={13} />看整页</Button>}
  </article>;
}

function activeCard({ thread, person, onOpen }) {
  const pct = percent(thread.progress);
  const waiting = threadAwaitingFinish(thread);
  return <Button variant="ghost" key={thread.name} className="active-thread-card" onClick={onOpen}>
    <div className="active-head">
      <img src={person.avatar} alt="" />
      <span className={`status-text ${threadStatusClass(thread.status)}`}>{person.name}</span>
      {thread.blocked_by && <span className="badge thread-blocked">卡住</span>}
      {waiting && <span className="badge thread-waiting">等结题</span>}
    </div>
    <h3>{thread.name}</h3>
    <div className="active-progress"><span className="progress"><i style={{ width: `${pct}%` }} /></span><small>{pct}%</small></div>
    {thread.blocked_by
      ? <p className="next-line thread-blocked">⛔ 卡在：{thread.blocked_by}</p>
      : waiting
        ? <p className="next-line">✓ 计划全做完了，等主人结题或加下一项</p>
        : thread.next && <p className="next-line"><span>↘</span><span>下一步：{thread.next}</span></p>}
  </Button>;
}

const previewEmpty = { projects: [], counts: [], maps: {}, asks: { state: 'loading', items: [] }, error: '' };
const threadPageOfTab = { active: ['/api/threads?status=building&limit=50'], discussing: ['/api/threads?kind=main&status=discussing&limit=50'] };

async function readProjects(get, patch, tab) {
  if (tab === 'pending') { patch({ projects: await get('/api/projects') }); return; }
  if (tab !== 'projects') return;
  const [projects, counts] = await Promise.all([get('/api/projects'), get('/api/threads?counts=project').then(readCounts)]);
  patch({ projects, counts, maps: await readRoots(get, projects) });
}

function previewRead(api, tab) {
  return async ({ signal, readStep, patch }) => {
    const get = route => readStep(() => api(route, { signal }));
    try {
      await readProjects(get, patch, tab);
      patch({ error: '' });
    } catch (error) { patch({ error: error.message }); }
    try {
      const payload = await get('/api/asks');
      patch({ asks: { state: 'ok', items: Array.isArray(payload?.asks) ? payload.asks : [] } });
    } catch { patch({ asks: { state: 'failed', items: [] } }); }
  };
}

function BoardPreview({ api, open, agents, avatars, workspaces, sideWindows, sideDirectory, client, connected, onSendTopic, onOpenBoard }) {
  const [tab, setTab] = useState('active');
  const recipients = useBoardRead(pendingRecipients, [api, tab], readBoardRecipients(api, tab === 'pending'));
  const [replyTo, setReplyTo] = useState(null), [shareTo, setShareTo] = useState(null), replySubmit = useSubmitEach();
  useEffect(() => { if (!connected) setShareTo(null); }, [connected]);
  const [refreshKey, setRefreshKey] = useState(0);

  const keys = [api, tab, refreshKey];
  const [{ projects, counts, maps, asks, error: readError }, reader] = useBoardReader(previewEmpty, keys, api);
  useBoardPoll(reader, keys, store => store.read(previewRead(api, tab)), 10000, open);
  const pages = usePolledPages(api, threadPageOfTab[tab] || [], { enabled: open && tab in threadPageOfTab });
  const error = readError || pages.error?.message || '';

  const names = recipients.state === 'ok' ? recipients.list : null;
  const onConflict = () => setRefreshKey(k => k + 1);
  const { undelivered, onReply, onSent } = useAskSent(setReplyTo, onConflict);
  const actions = useAskActions({ api, recipients: names, submit: replySubmit, onReply, onSent, onConflict });
  const asksList = asks.state === 'ok' ? pendingOverview(asks.items, projects) : null;
  const active = tab === 'active' ? pages.rows : [];
  useKnownSides(sideDirectory, askWindowIds(asks.state === 'ok' ? asks.items : [], undelivered), active.map(thread => thread.name));
  const discussing = tab === 'discussing' ? pages.rows : [];
  return <div className="inspector-board">
    <TabList className="inspector-board-tabs">
      {[['active', '施工中'], ['pending', '待拍板'], ['discussing', '讨论中'], ['projects', '项目']].map(([key, label]) => (
        <Button variant="tab" className="inspector-board-tab" key={key} role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>{label}</Button>
      ))}
    </TabList>
    {error && <ErrorState>{error}</ErrorState>}
    <div className="inspector-pane">
      {tab === 'projects' && <>
        <p className="muted">项目只作简要预览，点「看整页」进项目。</p>
        {projects.map(project => miniProjectCard({
          card: projectCard(project, counts, maps[project.id], asks.state === 'ok' ? asks.items : asks.state),
          onOpen: () => onOpenBoard({ layer: 'map', project: project.id }),
        }))}
        {!projects.length && !error && <EmptyState>还没有项目。</EmptyState>}
      </>}
      {tab === 'active' && <>
        <p className="muted">显示现在在谁手里、主线进度和下一步。</p>
        {active.map(thread => activeCard({
          thread, person: windowIdentity(thread.holder || thread.owner, workspaces, agents, sideWindows, avatars),
          onOpen: () => onOpenBoard({ layer: 'thread', name: thread.name }),
        }))}
        {!active.length && pages.loaded && pages.nextCursor == null && !error && <EmptyState>现在没有施工中的线。</EmptyState>}
        <PageMore pages={pages} />
      </>}
      {tab === 'discussing' && <>
        {discussing.map(thread => <article key={thread.name} className="active-thread-card discussion-thread-card">
          <Button variant="ghost" className="discussion-thread-open" onClick={() => onOpenBoard({ layer: 'thread', name: thread.name })}><h3>{thread.name}</h3>{thread.next && <p className="next-line">{thread.next}</p>}</Button>
          <Tooltip text="分享话题"><IconButton className="thread-share" aria-label={`分享话题：${thread.name}`} disabled={!connected} onClick={() => setShareTo(thread)}><ShareNetworkIcon size={16} weight="light" /></IconButton></Tooltip>
        </article>)}
        {!discussing.length && pages.loaded && pages.nextCursor == null && !error && <EmptyState>现在没有讨论中的线。</EmptyState>}
        <PageMore pages={pages} />
      </>}
      {tab === 'pending' && <>
        <p className="muted">直接显示所有待拍板事项；回复只递话，不会立刻收掉。</p>
        {asks.state === 'loading' && <LoadingState>正在读取待拍板…</LoadingState>}
        {asks.state === 'failed' && <ErrorState>待拍板读不到，等下再试。</ErrorState>}
        {asksList && asksList.map((ask) => (
          <article className="inspector-pending" key={ask.id}>
            <strong>{ask.text}</strong>
            <small>{ask.projectName} / {ask.thread} · {askAuthorName(ask, names)} · {askedAgo(ask.asked_at, ask.asked_at_estimated)}</small>
            {ask.state === 'replied' && ask.reply && <small className="ask-replied-note">你回过了 · 等 {askWindowName(ask, ask.reply.to, names, sideWindows)} 收</small>}
            {undelivered[ask.id] && <small className="ask-undelivered">没递到：{undelivered[ask.id].map((id) => askWindowName(ask, id, names, sideWindows)).join('、')}</small>}
            <div className="inspector-pending-actions">
              <Button variant="ghost" size="compact" onClick={() => onReply(ask)}>回复</Button>
              <Button variant="ghost" size="compact" disabled={actions.isPending(ask.id)} onClick={() => actions.agree(ask)}>同意</Button>
              {ask.can_dismiss && <Button variant="ghost" size="compact" disabled={actions.isPending(ask.id)} onClick={() => actions.dismiss(ask)}>收起</Button>}
              <Button variant="ghost" size="compact" onClick={() => onOpenBoard({ layer: 'thread', name: ask.thread })}>去看</Button>
            </div>
            {actions.errors[ask.id] && <ErrorState>{actions.errors[ask.id]}</ErrorState>}
          </article>
        ))}
        {asksList && !asksList.length && !error && <EmptyState>没有等你拍的事。</EmptyState>}
      </>}
    </div>
    {shareTo && connected && <ThreadShareDialog thread={shareTo} client={client} agents={agents} workspaces={workspaces} sideWindows={sideWindows} connected={connected} onSend={onSendTopic} onClose={() => setShareTo(null)} />}
    {replyTo && <AskReplyDialog
      api={api}
      sideWindows={sideWindows}
      ask={replyTo.ask}
      initialText={replyTo.initialText}
      submit={replySubmit}
      projectName={replyTo.ask.projectName}
      onClose={() => setReplyTo(null)}
      onConflict={onConflict}
      onSent={onSent}
    />}
  </div>;
}

export default function InspectorThreads({ api, open, agents, avatars, workspaces, sideWindows, sideDirectory, client, connected, onSendTopic, onOpenBoard }) {
  return BoardPreview({ api, open, agents, avatars, workspaces, sideWindows, sideDirectory, client, connected, onSendTopic, onOpenBoard: onOpenBoard || (() => {}) });
}
