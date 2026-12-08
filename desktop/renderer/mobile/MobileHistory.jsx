import React, { useContext, useState } from 'react';
import { ConversationOccluded } from '../src/Conversation.jsx';
import Button from '../src/Button.jsx';
import { EmptyState, LoadingState } from '../src/StatusMessage.jsx';
import PageEnd from '../src/PageEnd.jsx';
import { useSessionPages } from '../src/pagedSelection.js';
import { holdNewSessionText, newSessionHow } from '../src/humanReviewHoldLabel.js';
import { sessionChangeLocked, turnRunning } from '../src/windowStatus.js';

export default function MobileHistory({ crew, selected, connected, onChangeSession, switching, confirmNew = false }) {
  const room = crew.rooms[selected], agent = crew.agents[selected];
  const occluded = useContext(ConversationOccluded);
  const { data, loading, error, more } = useSessionPages(crew.api, selected, null, connected && !occluded);
  const [confirming, setConfirming] = useState(confirmNew);
  const running = turnRunning(room?.state || agent?.state);
  const locked = !connected || !agent || running || sessionChangeLocked(room) || switching;
  const change = (localSessionId, how) => {
    if (locked) return;
    setConfirming(false);
    return onChangeSession(localSessionId, how);
  };
  return <section className="mobile-history mobile-page" aria-label="会话记录">
    <h2>会话记录</h2><p>切换模型会话，窗口中的消息记录仍会保留。</p>
    <div className="mobile-session-list" aria-busy={loading}>
      {!data && loading && <LoadingState>加载中…</LoadingState>}
      {data && !data.rows.length && <EmptyState>暂无历史会话。</EmptyState>}
      {data?.rows.map(item => {
        const current = item.localSessionId && item.localSessionId === data.page.currentLocalSessionId;
        return <button key={item.localSessionId || item.sessionId} disabled={locked || !item.localSessionId || item.runner !== agent?.runner} aria-current={current ? 'true' : undefined} onClick={() => { if (item.localSessionId && item.runner === agent?.runner) return change(item.localSessionId); }}><span>{item.title || item.sessionId}<small>{item.runner} · {new Date(item.lastActiveAt).toLocaleString()}</small></span>{current && <span aria-label="当前会话">✓</span>}</button>;
      })}
      {(error || data?.rows.length > 0) && <PageEnd loading={loading} error={error} nextCursor={data?.page.nextCursor} onMore={more} errorText="会话记录没能读到。" />}
    </div>
    <Button disabled={locked || confirming} onClick={() => { if (!locked) setConfirming(true); }}>换窗（洗脸）</Button>
    {confirming && <div className="mobile-setting-confirm" role="alertdialog" aria-label="确认换窗"><p>{holdNewSessionText(agent?.humanReviewHold) || '留下交接再换新会话？'}</p><Button onClick={() => setConfirming(false)}>取消</Button><Button disabled={locked} onClick={() => change(undefined, newSessionHow(agent?.humanReviewHold))}>确定换窗</Button></div>}
  </section>;
}
