import React, { useState } from 'react';
import Button from './Button.jsx';
import BackgroundTaskLabel from './BackgroundTaskLabel.jsx';
import backgroundTaskOutcome from './backgroundTaskOutcome.js';
import './background-tasks.css';

export function BackgroundTaskSummary({ events }) {
  return <BackgroundTaskAction events={events} headingOnly />;
}

export default function BackgroundTaskAction({ events, onOpen, headingOnly, messageId }) {
  const [expanded, setExpanded] = useState(false);
  const event = events[0], finished = event.action === 'finished';
  const status = backgroundTaskOutcome(event);
  const Heading = finished && onOpen ? Button : 'div';
  return <section className="background-task-action" data-task-id={event.taskId} data-run-id={event.runId} data-chat-message-id={messageId}>
    <Heading className="background-task-action-heading" {...(finished && onOpen ? { variant: 'ghost', type: 'button', onClick: () => onOpen(event) } : {})}><span className="background-task-dot" aria-hidden="true" /><span>{finished ? <><BackgroundTaskLabel task={event} /> {event.description || event.taskId} {status}</> : `${events.length} background ${events.length === 1 ? 'agent' : 'agents'} launched`}</span></Heading>
    {!finished && !headingOnly && <div className="background-task-tree">{(expanded ? events : events.slice(0, 5)).map(item => {
      const body = <><BackgroundTaskLabel task={item} /><span>{item.description || item.taskId}</span></>;
      return onOpen ? <Button key={`${item.taskId}:${item.runId}`} variant="ghost" className="background-task-row" onClick={() => onOpen(item)}>{body}</Button> : <div key={`${item.taskId}:${item.runId}`} className="background-task-row">{body}</div>;
    })}{events.length > 5 && <Button variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起多余的' : `↓ 还有 ${events.length - 5} 只`}</Button>}</div>}
  </section>;
}
