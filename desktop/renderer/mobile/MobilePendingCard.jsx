import React from 'react';
import Button from '../src/Button.jsx';
import { askedAgo } from '../src/board/asked-ago.js';
import { askWindowName, askAuthorName } from '../src/board/ask-names.js';
import useAskActions from '../src/board/useAskActions.js';
import { ErrorState } from '../src/StatusMessage.jsx';

export default function MobilePendingCard({ api, ask, recipients, sides, missed, submit, onSent, onConflict, onOpenThread, onReply }) {
  const actions = useAskActions({ api, recipients, submit, onReply, onSent, onConflict });
  const replied = ask.state === 'replied';
  const sending = actions.isPending(ask.id);
  return <article className={`mobile-board-card mobile-pending-card${replied ? ' replied' : ''}`}>
    {replied && <p className="mobile-replied-state">回过了 · 等 {askWindowName(ask, ask.reply?.to, recipients, sides)} 收</p>}
    <h3>{ask.text}</h3>
    <p className="mobile-board-note">{ask.projectName || ask.project || '—'} / {ask.thread} · {askAuthorName(ask, recipients)} 问的 · 等了 {askedAgo(ask.asked_at, ask.asked_at_estimated)}</p>
    {replied && ask.reply && <div className="mobile-reply-history"><p className="mobile-board-note">回给 {askWindowName(ask, ask.reply.to, recipients, sides)}{ask.reply.cc?.length ? ` · 抄送 ${ask.reply.cc.map(id => askWindowName(ask, id, recipients, sides)).join('、')}` : ''}</p><p>{ask.reply.text}</p></div>}
    {!!missed?.length && <p className="mobile-undelivered" role="status">没递到：{missed.map(id => askWindowName(ask, id, recipients, sides)).join('、')}</p>}
    <div className="mobile-pending-actions">{onOpenThread ? <Button variant="ghost" onClick={() => onOpenThread(ask.thread)}>看这条线 ›</Button> : <span className="mobile-board-note">正在看这条线</span>}<div className="ask-actions"><Button onClick={() => onReply(ask)}>{replied ? '补充回复' : '回复'}</Button><Button variant="primary" disabled={sending} onClick={() => actions.agree(ask)}>同意</Button>{ask.can_dismiss && <Button disabled={sending} onClick={() => actions.dismiss(ask)}>收起</Button>}</div></div>
    {actions.errors[ask.id] && <ErrorState>{actions.errors[ask.id]}</ErrorState>}
  </article>;
}
