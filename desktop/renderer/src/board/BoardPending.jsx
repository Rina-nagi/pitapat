// 待拍板总览：/api/asks 读回来的件一表（问的是什么 / 谁问的 / 等了多久 / 项目 / 线），
// 等得最久的在前（pendingOverview 排的）。点行进那条线；点「回复」只开弹窗。
// 回过的那件还在原处：状态行在最上（你回过了 · 等谁收 / 回给谁抄送谁 / 你回的那段），
// 「回复」钮还在（可以再回）。
import React from 'react';
import Button from '../Button.jsx';
import { askedAgo } from './asked-ago.js';
import { askWindowIds, askWindowName, askAuthorName } from './ask-names.js';
import { useKnownSides } from '../sideDirectory.js';
import useAskActions from './useAskActions.js';
import { EmptyState, ErrorState } from '../StatusMessage.jsx';

function RepliedNote({ ask, recipients, sides }) {
  if (ask.state !== 'replied' || !ask.reply) return null;
  const to = askWindowName(ask, ask.reply.to, recipients, sides);
  const cc = (ask.reply.cc || []).map((id) => askWindowName(ask, id, recipients, sides));
  return <div className="ask-replied-note">
    <small>● 你回过了 · 等 {to} 收</small>
    <small>回给 {to}{cc.length ? ` · 抄送 ${cc.join('、')}` : ''}</small>
    <p>{ask.reply.text}</p>
  </div>;
}

export default function BoardPending({ api, items, recipients, sideWindows, sideDirectory, undelivered = {}, submit, onSent, onConflict, onOpenThread, onReply }) {
  useKnownSides(sideDirectory, askWindowIds(items, undelivered), []);
  const actions = useAskActions({ api, recipients, submit, onSent, onConflict, onReply });
  return <div className="board-pending">
    <div className="section-head">
      <div><h2>待拍板</h2><p className="muted">所有项目里等你拍的事，点一行去所属主线；「回复」直接在这里回。</p></div>
      <span className="badge">{items.length} 件</span>
    </div>
    {!items.length && <div className="board-state"><EmptyState as="section"><h2>没有等你拍的事</h2><p>线上有人问你就会出现在这里。</p></EmptyState></div>}
    {!!items.length && <section className="pending-table">
      <div className="pending-head"><span>问的是什么</span><span>谁问的</span><span>等了多久</span><span>项目</span><span>线</span><span></span></div>
      {items.map((ask) => (
        <div className="pending-row-wrap" key={ask.id}>
          {RepliedNote({ ask, recipients, sides: sideWindows })}
          <div className={`pending-row${ask.state === 'replied' ? ' replied' : ''}`}>
            <Button variant="ghost" className="pending-main" onClick={() => onOpenThread(ask.thread)}>
              <strong>{ask.text}</strong>
              <span>{askAuthorName(ask, recipients)}</span>
              <span>{askedAgo(ask.asked_at, ask.asked_at_estimated)}</span>
              <span>{ask.projectName}</span>
              <span>{ask.thread}</span>
            </Button>
            <div className="ask-actions"><Button variant="ghost" size="compact" className="ask-reply-open" onClick={() => onReply(ask)}>回复</Button><Button variant="ghost" size="compact" disabled={actions.isPending(ask.id)} onClick={() => actions.agree(ask)}>同意</Button>{ask.can_dismiss && <Button variant="ghost" size="compact" disabled={actions.isPending(ask.id)} onClick={() => actions.dismiss(ask)}>收起</Button>}</div>
          </div>
          {actions.errors[ask.id] && <ErrorState>{actions.errors[ask.id]}</ErrorState>}
          {undelivered[ask.id] && <small className="ask-undelivered">没递到：{undelivered[ask.id].map((id) => askWindowName(ask, id, recipients, sideWindows)).join('、')}</small>}
        </div>
      ))}
    </section>}
  </div>;
}
