import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import Button from './Button.jsx';
import Icon from './Icon.jsx';
import CloseButton from './CloseButton.jsx';
import IconButton from './IconButton.jsx';
import SearchHitText from './SearchHitText.jsx';
import { LoadingState } from './StatusMessage.jsx';
import { createChatSearch } from './chatSearchReader.js';
import { isShortcut } from './shortcutKey.js';
import { isComposing } from './imeComposition.js';
import { messageTime } from './timeText.js';
import useSearchWordMarks from './useSearchWordMarks.js';
import './conversation-search.css';

function useWindowSearch(client, windowId) {
  const [search] = useState(() => createChatSearch({ devices: () => [client.device()], clientOf: () => client, scope: { window: windowId } }));
  useEffect(() => search.dispose, [search]);
  return [search, useSyncExternalStore(search.subscribe, search.snapshot)];
}

function useOpenShortcut(active, onOpen) {
  useEffect(() => {
    if (!active) return;
    const open = event => {
      if (!isShortcut(event, 'f')) return;
      event.preventDefault();
      onOpen();
    };
    window.addEventListener('keydown', open);
    return () => window.removeEventListener('keydown', open);
  }, [active, onOpen]);
}

function HitList({ state, search, sessionId, name, onPick }) {
  const sentinel = useRef(null);
  useEffect(() => {
    const node = sentinel.current;
    if (!node || state.end || state.loadingMore) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) search.more(); });
    observer.observe(node);
    return () => observer.disconnect();
  }, [state.end, state.loadingMore, state.hits.length, search]);
  return <div className="conversation-search-list" role="list" aria-label="这扇窗里搜到的">
    {state.hits.map((hit, index) => <Button key={hit.id} variant="row" role="listitem" className="conversation-search-hit" onClick={() => onPick(index)}>
      <time>{messageTime(hit.ts)}</time>
      <small>{hit.localSessionId && sessionId && hit.localSessionId !== sessionId ? <span className="conversation-search-badge">以前的会话</span> : '这段会话'} · {hit.role === 'user' ? '你' : hit.sender || name}</small>
      <SearchHitText className="conversation-search-snippet" text={hit.snippet} marks={hit.marks} />
    </Button>)}
    {state.loadingMore && <LoadingState as="div">正在加载更多</LoadingState>}
    {!state.end && <div ref={sentinel} className="conversation-search-sentinel" />}
  </div>;
}

export default function ConversationSearchBar({ client, windowId, name, sessionId, open, active, onOpen, onClose, onJump }) {
  const [search, state] = useWindowSearch(client, windowId);
  const [at, setAt] = useState(0), [listed, setListed] = useState(false), [wanted, setWanted] = useState(null);
  const field = useRef(null), root = useRef(null);
  useSearchWordMarks(root, open && active ? state.query : '');
  useOpenShortcut(active, () => { onOpen(); field.current?.focus(); field.current?.select(); });
  useEffect(() => { if (open) field.current?.focus(); }, [open]);
  const go = index => { setAt(index); setWanted(null); onJump(state.hits[index]); };
  useEffect(() => { if (state.ready && state.hits.length) go(0); }, [state.query, state.ready]);
  useEffect(() => { if (wanted !== null && wanted < state.hits.length) go(wanted); }, [wanted, state.hits.length]);
  if (!open) return null;
  const empty = state.ready && !state.hits.length && state.end;
  const older = () => { if (at + 1 < state.hits.length) go(at + 1); else if (!state.end) { setWanted(at + 1); search.more(); } };
  const close = () => { search.search(''); setListed(false); onClose(); };
  const keyDown = event => {
    if (event.key === 'Escape' && !isComposing(event)) { event.preventDefault(); close(); }
    if (event.key === 'Enter' && !isComposing(event) && state.ready && !empty) { event.preventDefault(); if (event.shiftKey) { if (at > 0) go(at - 1); } else older(); }
  };
  return <div ref={root} className="conversation-search" role="search">
    <div className="conversation-search-bar">
      <label className="conversation-search-field"><Icon name="search" size={15} /><input ref={field} type="search" aria-label="在这扇窗里搜" placeholder="在这扇窗里搜" value={state.text} onChange={event => { setAt(0); search.search(event.target.value); }} onKeyDown={keyDown} /></label>
      {state.query && (state.reading ? <LoadingState as="span">正在搜…</LoadingState> : empty ? <span className="conversation-search-count">这扇窗里没有</span> : state.ready && <span className="conversation-search-count">第 {at + 1} 条{state.total !== null && <> / 共 {state.total} 条</>}</span>)}
      <IconButton aria-label="更早的一条" disabled={!state.ready || empty || (at + 1 >= state.hits.length && state.end)} onClick={older}><Icon name="up" size={14} /></IconButton>
      <IconButton aria-label="更新的一条" className="conversation-search-newer" disabled={!state.ready || empty || at === 0} onClick={() => go(at - 1)}><Icon name="up" size={14} /></IconButton>
      <Button size="compact" aria-pressed={listed} disabled={!state.ready || empty} onClick={() => setListed(value => !value)}>列表</Button>
      <CloseButton className="conversation-search-close" iconSize={12} aria-label="关掉搜索" onClick={close} />
    </div>
    {empty && <p className="conversation-search-hint">想搜别的窗口，用左边的搜索框。</p>}
    {listed && state.ready && !empty && <HitList state={state} search={search} sessionId={sessionId} name={name} onPick={index => { setListed(false); go(index); }} />}
  </div>;
}
