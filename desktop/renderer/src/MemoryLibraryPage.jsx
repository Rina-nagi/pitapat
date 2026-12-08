import React, { useRef, useState } from 'react';
import { EmptyState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import MemoryEntries from './MemoryEntries.jsx';
import MemoryExternalPage from './MemoryExternalPage.jsx';
import MemoryImport from './MemoryImport.jsx';
import MemoryRecall from './MemoryRecall.jsx';
import MemoryVectorSettings from './MemoryVectorSettings.jsx';
import MemoryWorkspaceSwitches from './MemoryWorkspaceSwitches.jsx';
import useMemoryWorkspaceSwitches from './useMemoryWorkspaceSwitches.js';
import { handoffModeUsesMemory } from './handoffModes.js';
import './memory-library.css';

export default function MemoryLibraryPage({ client, workspaces, agents, connected }) {
  const [selected, setSelected] = useState(() => workspaces.find(item => item.companion === true)?.id || workspaces[0]?.id || '');
  const [section, setSection] = useState('entries'), [busy, setBusy] = useState(false), [entriesReview, setEntriesReview] = useState(false);
  const [source, setSource] = useState('internal'), [starting, setStarting] = useState(false);
  const startLock = useRef(false);
  const onStarting = useRef(value => { startLock.current = value; setStarting(value); }).current;
  const external = source === 'external';
  const workspace = workspaces.find(item => item.id === selected) || workspaces.find(item => item.companion === true) || workspaces[0];
  const workspaceId = workspace?.id || '';
  const windowModes = workspace?.windows?.map(id => agents[id]?.compactKind) || [];
  const workOnly = windowModes.length > 0 && windowModes.every(kind => kind === 'work');
  const canUseMemory = windowModes.length === 0 || windowModes.some(handoffModeUsesMemory);
  const showWorkspaceMemory = !external && section !== 'vector' && !!workspace;
  const { locked, ...switches } = useMemoryWorkspaceSwitches({ client, workspaceId: showWorkspaceMemory && canUseMemory ? workspaceId : '', section, connected });
  return <section className="memory-library" aria-label="记忆库">
    <div className="memory-library-heading"><div><h1>记忆库</h1></div>{(external || section !== 'vector') && <Field as="select" id="memory-workspace" label="工作区" value={workspaceId} disabled={busy || starting || switches.saving || !workspaces.length || (external && !connected)} onChange={event => { if (!busy && !locked() && !startLock.current && (!external || connected)) setSelected(event.target.value); }}>{workspaces.map(item => <option key={item.id} value={item.id}>{item.displayName || item.id}</option>)}</Field>}</div>
    <div className="memory-library-source"><SegmentedControl aria-label="记忆库来源">{[['internal', '内置'], ['external', '外部']].map(([id, title]) => <Button key={id} aria-pressed={source === id} disabled={busy || starting || switches.saving || (external && !connected)} onClick={() => { if (!busy && !locked() && !startLock.current && (!external || connected)) setSource(id); }}>{title}</Button>)}</SegmentedControl></div>
    {external ? <MemoryExternalPage key={workspaceId} client={client} workspaceId={workspaceId} connected={connected} starting={starting} onStarting={onStarting} /> : <>
    {showWorkspaceMemory && (workOnly || canUseMemory) && <MemoryWorkspaceSwitches workOnly={workOnly} {...switches} />}
    <SegmentedControl aria-label="记忆库分区">{[['entries', '记忆条目'], ['import', '导入'], ['recall', '召回监控'], ['vector', '向量 key']].map(([id, title]) => <Button key={id} aria-pressed={section === id} disabled={busy} onClick={() => { if (!busy) { setSection(id); if (id === 'entries') setEntriesReview(false); } }}>{title}</Button>)}</SegmentedControl>
    {section === 'vector' ? <section className="memory-vector-section"><h2>向量 key</h2><MemoryVectorSettings id="memory-vector" client={client} connected={connected} onBusy={setBusy} /></section> : !workspaces.length ? <EmptyState>还没有工作区，先新建一个工作区。</EmptyState> : section === 'entries' ? <MemoryEntries key={`${workspaceId}:${entriesReview}`} client={client} workspaceId={workspaceId} connected={connected} onBusy={setBusy} initialReviewOnly={entriesReview} /> : section === 'import' ? <MemoryImport key={workspaceId} client={client} workspaceId={workspaceId} connected={connected} onBusy={setBusy} onOpenReview={() => { setEntriesReview(true); setSection('entries'); }} /> : <MemoryRecall key={workspaceId} client={client} workspaceId={workspaceId} connected={connected} />}
    </>}
  </section>;
}
