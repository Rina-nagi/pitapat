import React, { useEffect, useRef } from 'react';
import Button from '../src/Button.jsx';
import Icon from '../src/Icon.jsx';
import MobileIconButton from '../src/MobileIconButton.jsx';
import SearchHitText from '../src/SearchHitText.jsx';
import { LoadingState } from '../src/StatusMessage.jsx';
import { messageTime } from '../src/timeText.js';
import './mobile-search.css';

export function FindHead({ find, under, onCancel }) {
  const field = useRef(null);
  useEffect(() => { if (!under) field.current?.focus(); }, []);
  return <header className="mobile-find-head" role="search">
    <label className="mobile-search-field"><Icon name="search" size={16} /><input ref={field} type="search" enterKeyHint="search" aria-label="在这扇窗里搜" placeholder="在这扇窗里搜" value={find.state.text} onChange={event => find.type(event.target.value)} />
      {find.state.text && <MobileIconButton label="清空" onClick={() => { find.type(''); field.current?.focus(); }}><Icon name="close" size={12} /></MobileIconButton>}</label>
    <Button variant="ghost" onClick={onCancel}>取消</Button>
  </header>;
}

function findCount({ state, at, empty, failed }) {
  if (!state.query) return '';
  if (state.reading) return <LoadingState as="span">正在搜…</LoadingState>;
  if (failed.length) return '这台没搜成';
  if (empty) return '这扇窗里没有';
  if (!state.ready || !state.hits.length) return '';
  return state.total === null ? `第 ${at + 1} 条` : `第 ${at + 1} 条 / 共 ${state.total} 条`;
}

export function FindBar({ find }) {
  const { state, at, empty, listed, failed } = find;
  const idle = !state.ready || empty || !state.hits.length;
  return <>
    {empty && <p className="mobile-find-hint" role="status">想搜别的窗口，回首页上面的搜索框搜。</p>}
    {listed ? <div className="mobile-find-bar"><Button variant="ghost" size="compact" onClick={() => find.list(false)}>在对话里看</Button><span className="mobile-find-count">{state.total === null ? '' : `共 ${state.total} 条`}</span></div>
      : <div className="mobile-find-bar">
        <Button variant="ghost" size="compact" disabled={idle} onClick={() => find.list(true)}>列表</Button>
        <span className="mobile-find-count" role="status">{findCount(find)}</span>
        {failed.length > 0 && <Button size="compact" onClick={find.retry}>重试</Button>}
        <MobileIconButton label="更早的一条" disabled={idle || (at + 1 >= state.hits.length && state.end)} onClick={find.older}><Icon name="up" size={16} /></MobileIconButton>
        <MobileIconButton label="更新的一条" className="mobile-find-newer" disabled={idle || at === 0} onClick={find.newer}><Icon name="up" size={16} /></MobileIconButton>
      </div>}
  </>;
}

export function FindList({ find, sessionId, name, avatars, under }) {
  const { state } = find;
  const sentinel = useRef(null);
  useEffect(() => {
    const node = sentinel.current;
    if (under || !node || state.end || state.loadingMore || find.paused) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) find.more(); });
    observer.observe(node);
    return () => observer.disconnect();
  }, [under, state.end, state.loadingMore, state.hits.length, find.paused]);
  return <div className="mobile-find-list" role="list" aria-label="这扇窗里搜到的">
    {state.hits.map((hit, index) => <Button key={hit.id} variant="row" role="listitem" className="mobile-search-row" onClick={() => find.pick(index)}>
      <img src={hit.role === 'user' ? avatars.user : avatars.window} alt="" />
      <span className="mobile-search-text"><span className="mobile-search-line"><time>{messageTime(hit.ts)}</time></span>
        <small>{hit.localSessionId && sessionId && hit.localSessionId !== sessionId ? <span className="mobile-search-badge">以前的会话</span> : '这段会话'} · {hit.role === 'user' ? '你' : hit.sender || name}</small>
        <SearchHitText className="mobile-search-snippet" text={hit.snippet} marks={hit.marks} /></span>
    </Button>)}
    {state.loadingMore && <LoadingState as="div">正在加载更多</LoadingState>}
    {!state.end && <div ref={sentinel} className="mobile-search-sentinel" />}
  </div>;
}
