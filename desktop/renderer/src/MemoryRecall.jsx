import React, { useEffect, useRef, useState } from 'react';
import { LoadingState, EmptyState, ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import MemoryRecallRound from './MemoryRecallRound.jsx';
import { createMemoryRecallReader, initialRecall } from './memoryReaders.js';

export default function MemoryRecall({ client, workspaceId, connected }) {
  const [list, setList] = useState(initialRecall);
  const [expanded, setExpanded] = useState(null);
  const reader = useRef(null);
  const read = () => reader.current?.read();
  useEffect(() => {
    const selected = createMemoryRecallReader(client, workspaceId, connected);
    reader.current = selected; setExpanded(null);
    setList(selected.snapshot()); selected.subscribe(setList); void selected.read();
    return () => { reader.current = null; selected.dispose(); };
  }, [client, workspaceId, connected]);
  return <div className="memory-recall">
    <div className="memory-toolbar"><p className="memory-help">最近 50 轮有候选的召回记录。</p><Button disabled={!connected || list.loading} onClick={read}>刷新</Button></div>
    {list.loading ? <LoadingState>正在读取召回记录…</LoadingState> : list.error ? <div className="memory-actions"><ErrorState>{list.error}</ErrorState><Button disabled={!connected} onClick={read}>重试</Button></div> : !list.rounds.length ? <EmptyState>还没有召回记录：你跟陪伴小机说话、对上触发词以后会在这里。</EmptyState> : <div className="memory-entry-list">{list.rounds.map(round => <MemoryRecallRound key={round.id} round={round} expanded={expanded === round.id} onToggle={() => setExpanded(expanded === round.id ? null : round.id)} />)}</div>}
  </div>;
}
