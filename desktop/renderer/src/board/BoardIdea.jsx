import React, { useMemo } from 'react';
import { EmptyState } from '../StatusMessage.jsx';
import { threadLogTime } from './board-data.js';
import { threadLogPhase, threadStatusText } from './thread-words.js';
import { orderStatusText } from '../orderStatus.js';
import ThreadLog from './ThreadLog.jsx';
import { threadLogReader } from './threadLogReader.js';

export default function BoardIdea({ thread, api, actions }) {
  const branches = Array.isArray(thread.branches) ? thread.branches : [];
  const plan = Array.isArray(thread.plan) ? thread.plan : [];
  const orders = Array.isArray(thread.orders) ? thread.orders : [];
  const log = Array.isArray(thread.log) ? thread.log : [];
  const logCount = typeof thread.log_count === 'number' ? thread.log_count : log.length;
  const readLog = useMemo(() => threadLogReader(api, thread.name), [api, thread.name]);
  return <article className="idea-detail">
    <span className="badge status-discussing">讨论中</span> <span className="badge">公共线</span>
    <h2>{thread.name}</h2>
    {thread.goal && <p>{thread.goal}</p>}
    <section className="box thread-settled">
      <h3>现在</h3><p>{thread.next || '还没写'}</p>
    </section>
    {actions}
    <section className="box">
      <h3>讨论日志 · {logCount} 条（只往后加，不改不删）</h3>
      {logCount ? <ThreadLog readPage={readLog} view={`${thread.name}\u0000${threadLogPhase(thread)}`} latest={log} cursor={thread.log_cursor ?? null}
        errorText="更早的日志没能读到。"
        renderEntry={(entry, index) => <div className="thread-log-line" key={entry.id ?? index}>
          {threadLogTime(entry) && <time>{threadLogTime(entry)}</time>}
          <span className="thread-log-who">{entry.who}</span><span>{entry.what}</span>
        </div>} /> : <EmptyState>没有讨论日志。</EmptyState>}
    </section>
    {(thread.holder || plan.length > 0 || branches.length > 0 || orders.length > 0) && <div className="box idea-facts">
      {thread.holder && <p><b>{thread.holder}</b> 拿着。</p>}
      {!!plan.length && <><h3>计划 · 共 {plan.length} 项</h3><ol className="board-timeline">
        {plan.map((item, index) => <li key={item.idx || index}>
          <span className="timeline-dot">{item.done ? '✓' : ''}</span>
          <div className="timeline-card"><p>{item.text}</p></div>
        </li>)}
      </ol></>}
      {!!branches.length && <p>分支 {branches.length} 条：{branches.map(branch => `${branch.name} · ${threadStatusText(branch.status)}`).join('、')}</p>}
      {!!orders.length && <><h3>工单 · {orders.length} 张</h3><ul>{orders.map(order => <li key={order.id}>{order.id} · {order.title} · {orderStatusText(order.status)}</li>)}</ul></>}
    </div>}
  </article>;
}
