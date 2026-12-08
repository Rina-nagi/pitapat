import React from 'react';
import Button from '../Button.jsx';
import { percent, stepText } from './board-data.js';
import { threadDiscussing, threadFinished, threadAwaitingFinish, threadStatusText } from './thread-words.js';

export default function mapLineRow({ thread, plan, onOpen }) {
  const finished = threadFinished(thread);
  const blocked = thread.blocked_by;
  const waiting = threadAwaitingFinish(thread);
  const position = finished ? '已结题' : blocked ? `卡在：${blocked}` : waiting ? '全做完 · 等主人结题'
    : threadDiscussing(thread) ? `现在：${thread.next || '还没写'}` : stepText(thread.progress);
  return <Button variant="ghost" key={thread.name} className={`line-row${finished ? ' thread-finished' : ''}`} onClick={() => onOpen(thread.name)}>
    <span className="line-row-name">
      <strong>{thread.name}</strong>
      <span className="status-tag">{threadStatusText(thread.status)}</span>
      {blocked && <span className="badge thread-blocked">卡住</span>}
      {waiting && <span className="badge thread-waiting">等结题</span>}
      <span className="line-row-step">{[thread.holder, position].filter(Boolean).join(' · ')}</span>
      {!threadDiscussing(thread) && <span className="progress"><i style={{ width: `${percent(thread.progress)}%` }} /></span>}
    </span>
    {plan !== undefined && <small className="line-row-plan">{plan}</small>}
  </Button>;
}
