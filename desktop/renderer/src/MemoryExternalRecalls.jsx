import React, { useState } from 'react';
import { EmptyState } from './StatusMessage.jsx';
import MemoryRecallRound from './MemoryRecallRound.jsx';

export default function MemoryExternalRecalls({ report }) {
  const [expanded, setExpanded] = useState(null);
  return <>
    <p className="memory-help">最近的记录在上，展开看这一轮浮了什么。</p>
    {report.skipped > 0 && <p className="memory-external-notice">有 {report.skipped} 行召回记录没读懂，已跳过。</p>}
    {report.rounds.length ? <div className="memory-entry-list">{report.rounds.map(round => <MemoryRecallRound key={round.id} round={round} expanded={expanded === round.id} onToggle={() => setExpanded(expanded === round.id ? null : round.id)} />)}</div> : <EmptyState>还没有召回记录：小机接好以后，你每说一句话这里会多一轮。</EmptyState>}
  </>;
}
