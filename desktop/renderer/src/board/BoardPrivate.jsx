import { EmptyState, ErrorState, LoadingState } from '../StatusMessage.jsx';
import React from 'react';
import { avatarFor } from '../avatars.js';
import { askerName } from './ask-names.js';
import { isOfflineError } from './board-data.js';
import { groupPrivateThreads, privateStatus } from './private-watch-data.js';
import PageMore from './PageMore.jsx';
import { usePolledPages } from './threadPages.js';
import './private-watch.css';

const PRIVATE_PAGE = ['/api/threads?space=private&limit=50'];

export default function BoardPrivate({ api, recipients }) {
  const pages = usePolledPages(api, PRIVATE_PAGE);
  const shown = { items: pages.loaded ? pages.rows : null, error: pages.error ? (isOfflineError(pages.error) ? 'offline' : 'failed') : '' };
  return <section className="private-watch-page board-private">
    <p className="private-watch-intro">私有线只有鼠自己和你能看到，别的鼠的列表里不出现。</p>
    {shown.error === 'offline' && (shown.items === null
      ? <div className="board-state"><ErrorState as="section"><h2>家里连不上</h2><p>我们家的线、单和地图都在服务器上。现在看不到最新状态，这里不显示本机那份旧数据。</p><p className="board-state-note">连接恢复后再读。</p></ErrorState></div>
      : <ErrorState>家里连不上，暂时保留上次读到的内容。连接恢复后再读。</ErrorState>)}
    {shown.error === 'failed' && <ErrorState>私有线读不到，等下自动再读。</ErrorState>}
    {shown.items === null && !shown.error && <LoadingState>正在读取私有线…</LoadingState>}
    {shown.items?.length === 0 && pages.nextCursor == null && !shown.error && <EmptyState>还没有私有线</EmptyState>}
    {shown.items && groupPrivateThreads(shown.items).map(({ owner, items }) => <section className="private-group" key={owner}>
      <header className="private-group-head"><img src={avatarFor(owner, undefined, askerName(owner, recipients))} alt="" /><h2>{askerName(owner, recipients)}</h2><span>{items.length} 条</span></header>
      {items.map(thread => <article key={thread.name} className={`private-row${thread.status === 'done' ? ' ended' : ''}`}>
        <span className="private-status">{privateStatus(thread.status)}</span>
        <div><small>想法</small><strong>{thread.name}</strong></div>
        <div><small>目标</small><span>{thread.goal_head || thread.goal || '—'}</span></div>
        <div><small>下一步</small><span>{thread.next || '—'}</span></div>
      </article>)}
    </section>)}
    <PageMore pages={pages} />
  </section>;
}
