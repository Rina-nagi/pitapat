import React, { useLayoutEffect, useRef, useState } from 'react';
import { LoadingState, EmptyState, ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import MemoryExternalPrompt from './MemoryExternalPrompt.jsx';
import MemoryExternalEntries from './MemoryExternalEntries.jsx';
import MemoryExternalRecalls from './MemoryExternalRecalls.jsx';
import { externalError, externalRoute, externalTrust } from './memoryExternalApi.js';
import { memoryOffline } from './memoryEntryPresentation.js';
import { createExternalSummaryReader, createExternalDetailReader, initialExternalSummary } from './memoryExternalReader.js';
import { useSubmitEach } from './useSubmit.js';

const refused = 'App 不读这份：它不是普通文件，或者 .mousecrew / external-memory 是链接。请让小机照接入说明重写。';
const unreadable = '这份暂时读不了，请稍后刷新。';
const sections = { entries: '记忆条目', recalls: '召回监控' };

export default function MemoryExternalPage({ client, workspaceId, connected, starting, onStarting }) {
  const route = externalRoute(workspaceId);
  const summaryReader = useRef(null), promptOpener = useRef(null);
  const scope = [client, route, connected, workspaceId, onStarting];
  const starts = useSubmitEach({ scope, onPendingChange: onStarting });
  const [status, setStatus] = useState(initialExternalSummary), [detail, setDetail] = useState(null);
  const [section, setSection] = useState('entries'), [prompt, setPrompt] = useState(false);
  const { summary, error, startError, loading } = status;
  const currentDetail = detail?.summary === summary && detail?.section === section ? detail : null;
  const noFiles = summary?.entries.state === 'missing' && summary.recalls.state === 'missing';
  const present = summary?.entries.state === 'present' || summary?.recalls.state === 'present';
  const file = summary?.started ? summary[section] : null;
  useLayoutEffect(() => {
    setStatus(initialExternalSummary); setPrompt(false); setSection('entries');
    if (!connected || !workspaceId) return;
    const reader = createExternalSummaryReader(client, route);
    summaryReader.current = reader;
    reader.subscribe(setStatus); void reader.read();
    return () => { summaryReader.current = null; reader.dispose(); };
  }, scope);
  useLayoutEffect(() => {
    setDetail(null);
    const currentSummary = summaryReader.current?.snapshot();
    if (!connected || loading || error || section !== 'recalls' || file?.state !== 'present' || currentSummary?.summary !== summary) return;
    const reader = createExternalDetailReader(client, route, section, summary);
    reader.subscribe(setDetail); void reader.read();
    return reader.dispose;
  }, [client, route, connected, section, summary, file, loading, error]);

  const refresh = () => {
    if (!starts.isPending('start')) void summaryReader.current?.read();
  };
  const start = async () => {
    const reader = summaryReader.current;
    if (!reader || reader.snapshot().loading || summary?.started) return;
    await starts.run('start', async ({ signal, current }) => {
      reader.clearErrors();
      try {
        const value = await client.api(`${route}/start`, { method: 'POST', body: {}, signal });
        if (!current()) return;
        reader.acceptStart(value);
        setPrompt(true);
      } catch (error) {
        if (current()) void reader.read(externalError(error, true));
      }
    });
  };

  if (!connected) return <ErrorState>{memoryOffline}</ErrorState>;
  if (!workspaceId) return <EmptyState>还没有工作区，先新建一个工作区。</EmptyState>;
  const missing = section === 'entries' ? '还没看到条目快照。' : '还没看到召回记录。';
  return <section className="memory-external" aria-label="外部记忆库">
    {startError && <ErrorState>{startError}</ErrorState>}
    {error && <ErrorState>{error}</ErrorState>}
    {!summary ? (loading ? <LoadingState>正在读取外部记忆库…</LoadingState> : <div><Button onClick={refresh}>刷新</Button></div>) : !summary.started ?
      <div className="memory-external-welcome">
        <div><h2>还没有接入外部记忆库</h2><EmptyState>已经有自己的记忆库？让小机把条目和召回记录接到这里看。</EmptyState></div>
        <div className="memory-actions"><Button variant="primary" busy={starting} disabled={loading} onClick={start}>接入</Button></div>
        <p className="memory-help">{externalTrust}</p>
      </div> : <>
        <header className="memory-external-header">
          <div><h2>外部记忆库</h2><p className="memory-help">{present ? '已接入 · 这个工作区 · App 只读' : '还没看到接入结果 · 这个工作区'}</p></div>
          <div className="memory-actions"><Button ref={promptOpener} onClick={() => setPrompt(true)}>查看接入说明</Button><Button busy={loading} onClick={refresh}>刷新</Button></div>
        </header>
        {noFiles ? <div className="memory-external-welcome"><h3>条目和召回记录都还没到</h3><EmptyState>请让小机核一下，是否在这个工作区完成了接入。写好后回来刷新。</EmptyState></div> : <>
          <SegmentedControl className="memory-external-segments" aria-label="外部记忆库分区">{Object.entries(sections).map(([id, title]) => <Button key={id} aria-pressed={section === id} onClick={() => { if (id !== section) { setPrompt(false); setSection(id); } }}>{title}</Button>)}</SegmentedControl>
          {loading ? <LoadingState>正在刷新外部记忆库…</LoadingState> : error ? null : file.state === 'missing' ? <EmptyState>{missing}</EmptyState> : file.state !== 'present' ? <ErrorState>{file.state === 'refused' ? refused : unreadable}</ErrorState> : section === 'entries' ?
            <MemoryExternalEntries client={client} route={route} summary={file} /> :
            !currentDetail ? <LoadingState>正在读取{sections[section]}…</LoadingState> : currentDetail.error ? <ErrorState>{currentDetail.error}</ErrorState> : <MemoryExternalRecalls report={currentDetail.value} />}
        </>}
      </>}
    {prompt && <MemoryExternalPrompt client={client} route={route} returnFocusRef={promptOpener} onClose={() => setPrompt(false)} />}
  </section>;
}
