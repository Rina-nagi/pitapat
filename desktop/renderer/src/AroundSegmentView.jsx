import React, { useEffect, useRef } from 'react';
import Button from './Button.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { useChatScrollFollow } from './scrollFollow.js';
import { ChatScrollCommit } from './scrollFollowGeometry.js';
import JumpToLatest from './JumpToLatest.jsx';
import MessageCopyProvider from './MessageCopyProvider.jsx';
import { OrdinaryConversation } from './ordinaryConversation.js';
import useSearchHitFocus from './useSearchHitFocus.js';
import { useAroundSegment } from './aroundSegment.js';
import './search-jump.css';

function useEdge(follow, enabled, load) {
  const sentinel = useRef(null);
  useEffect(() => {
    const node = sentinel.current, root = follow.scrollRef.current;
    if (!enabled || !node || !root) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) load(); }, { root });
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, load]);
  return sentinel;
}

function Edge({ sentinel, end, reading, failed, onRetry, texts }) {
  if (end) return <p className="segment-edge">{texts.end}</p>;
  if (failed) return <div className="segment-edge"><ErrorState as="span">{texts.failed} <Button variant="link" size="compact" onClick={onRetry}>重试</Button></ErrorState></div>;
  if (reading) return <div className="segment-edge"><LoadingState as="span">{texts.reading}</LoadingState></div>;
  return <p ref={sentinel} className="segment-edge">{texts.more}</p>;
}

const olderTexts = { end: '这扇窗最早的消息就到这里', failed: '更早的没加载出来', reading: '正在加载更早的', more: '往上翻接着加载更早的' };
const newerTexts = { end: '这扇窗最新的消息就到这里', failed: '更新的没加载出来', reading: '正在加载更新的', more: '往下翻接着加载更新的' };

function useArrivedSince(latest) {
  const base = useRef(null);
  if (!base.current) base.current = new Set(latest.map(message => message.id));
  return latest.filter(message => !message.optimistic && !base.current.has(message.id)).length;
}

export default function AroundSegmentView({ client, channel, jump, version, toMessages, latest, group, className = 'conversation-content', label = 'Messages', current = false, onLatest, onFailure, children }) {
  const segment = useAroundSegment(client, channel, jump.hit.id, `${jump.serial}:${version ?? 0}`);
  const messages = toMessages(segment.rows), focusKey = jump.serial, newCount = useArrivedSince(latest);
  useEffect(() => { if (segment.failure === 'gone' || segment.failure === 'unsupported') onFailure(segment.failure); }, [segment.failure]);
  const follow = useChatScrollFollow({ group, items: messages, anchorSelector: '[data-chat-message-id]' });
  useSearchHitFocus(follow, messages, segment.ready ? { key: focusKey, rowId: segment.target, current } : null);
  const top = useEdge(follow, segment.ready && segment.older !== null && !segment.readingOlder && segment.edgeFailed !== 'older', segment.older);
  const bottom = useEdge(follow, segment.ready && segment.newer !== null && !segment.readingNewer && segment.edgeFailed !== 'newer', segment.newer);
  if (segment.failure === 'failed') return <div className={`${className} segment-edge`}><ErrorState as="span">这一段没读出来 <Button variant="link" size="compact" onClick={segment.retry}>重试</Button></ErrorState></div>;
  if (!segment.ready) return <div className={`${className} segment-edge`}><LoadingState as="span">正在打开这一段</LoadingState></div>;
  return <>
    <MessageCopyProvider enabled={!group} scrollRef={follow.scrollRef} onProcessLayout={follow.onProcessLayout}><OrdinaryConversation.Provider value={!group}><ChatScrollCommit capture={follow.captureBeforeLayout}>
      <div ref={follow.scrollRef} className={`${className}${group ? '' : ' ordinary-conversation'}`} aria-label={label} role="log" tabIndex={0} onLoad={follow.onMediaLoad}>
        <Edge sentinel={top} end={segment.older === null} reading={segment.readingOlder} failed={segment.edgeFailed === 'older'} onRetry={segment.older} texts={olderTexts} />
        {children(messages, { segment: true })}
        <Edge sentinel={bottom} end={segment.newer === null} reading={segment.readingNewer} failed={segment.edgeFailed === 'newer'} onRetry={segment.newer} texts={newerTexts} />
      </div>
    </ChatScrollCommit></OrdinaryConversation.Provider></MessageCopyProvider>
    {onLatest && <div className="jump-latest-dock"><JumpToLatest count={newCount} onJump={onLatest} /></div>}
  </>;
}
