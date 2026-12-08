import React, { useState } from 'react';
import Button from './Button.jsx';
import BackgroundTaskLabel from './BackgroundTaskLabel.jsx';
import './background-tasks.css';

export default function BackgroundTaskWaiting({ snapshot, disconnected, onOpen }) {
  const [expanded, setExpanded] = useState(false), [all, setAll] = useState(false);
  const tasks = snapshot?.tasks || [];
  const stale = disconnected || snapshot?.unavailable;
  if (!tasks.length) return stale ? <p className="background-task-note" role="status">暂时拿不到最新状态</p> : null;
  return <section className="background-task-waiting" aria-label="等待中的任务">
    <Button variant="disclosure" size="compact" type="button" className="background-task-toggle" aria-expanded={expanded} onClick={() => { setExpanded(!expanded); setAll(false); }}>{tasks.length} in background</Button>
    {stale && <p className="background-task-note" role="status">暂时拿不到最新状态 · 保留上次收到的列表</p>}
    {expanded && <><ul className="background-task-list">{(all ? tasks : tasks.slice(0, 5)).map(task => <li key={task.taskId}>
      <Button variant="ghost" className="background-task-row" onClick={() => onOpen({ ...task, sessionId: snapshot.sessionId })}><BackgroundTaskLabel task={task} /><span><span>{task.description || task.taskId}</span><span className="background-task-note">{task.lastActivity || (task.kind === 'agent' ? '正在运行 · 暂无新进展' : '运行中 · 没有进度上报')}</span></span></Button>
    </li>)}</ul>{tasks.length > 5 && <Button variant="ghost" onClick={() => setAll(!all)}>{all ? '收起多余的' : `↓ 还有 ${tasks.length - 5} 只`}</Button>}</>}
  </section>;
}
