import React, { useContext } from 'react';
import ActivityArc from './ActivityArc.jsx';
import { OrdinaryConversation } from './ordinaryConversation.js';
import ActivityLabel from './ActivityLabel.jsx';
import ThoughtMark from './ThoughtMark.jsx';
import { flowHeading } from './FlowEvent.jsx';
import { useLiveClock } from './liveDuration.js';
import { thoughtLabel, toolOutcome } from './traceLabels.js';
import toolTitle from './toolTitle.js';
import Tooltip from './Tooltip.jsx';
import './activity-indicator.css';

export default function ProcessSummary({ item, activity, waiting }) {
  const arc = useContext(OrdinaryConversation);
  const kind = activity ? 'activity' : item.type === 'thought' ? 'thought' : item.type === 'flow' ? 'flow' : 'tool';
  const running = activity ? !waiting : item.status === 'running';
  const now = useLiveClock(!activity && running);
  let content, mark;
  if (activity) content = <ActivityLabel activity={activity} waiting={waiting} />;
  else if (kind === 'thought') {
    content = <span className="trace-title">{thoughtLabel(item, now)}</span>;
    mark = <ThoughtMark />;
  } else if (kind === 'flow') {
    const { glyph, side } = flowHeading(item);
    content = <><span className="flow-text">{item.text}</span>{side && <time className="flow-time" dateTime={item.ts}>{side}</time>}</>;
    mark = <span className="flow-glyph" aria-hidden="true">{glyph}</span>;
  } else {
    const title = toolTitle({ name: item.name || item.label, display: item.display });
    content = <><Tooltip text={title}><span className="trace-title">{title}</span></Tooltip><span className="trace-outcome">{toolOutcome(item, now)}</span></>;
    mark = item.status === 'done' ? '✓' : '×';
  }
  const state = activity ? 'activity-indicator activity-heading' : kind === 'flow' ? `flow-event flow-${item.kind}` : item.status;
  return <span className={`process-summary process-current-${kind} ${state}`} role={activity || kind === 'flow' ? 'status' : undefined}>
    <span className="trace-indicator process-summary-mark">{activity || running ? <ActivityArc animated={running} arc={arc} /> : mark}</span>
    {content}
  </span>;
}
