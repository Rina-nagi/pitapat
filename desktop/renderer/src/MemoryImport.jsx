import React, { useEffect, useRef, useState } from 'react';
import { LoadingState, ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import CopyStatus from './CopyStatus.jsx';
import useCopyText from './useCopyText.js';
import Field from './Field.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import MemoryImportResults from './MemoryImportResults.jsx';
import { memoryImportError } from './memoryImportPresentation.js';
import { useSubmitEach } from './useSubmit.js';
import { createMemoryImportLimitReader, createMemoryImportPromptReader, initialImportLimit, initialImportPrompt } from './memoryReaders.js';
import { memoryOffline } from './memoryEntryPresentation.js';

export default function MemoryImport({ client, workspaceId, connected, onBusy, onOpenReview }) {
  const [format, setFormat] = useState('list'), [drafts, setDrafts] = useState({ list: '', worldbook: '' }), [filenames, setFilenames] = useState({ list: '', worldbook: '' });
  const [prompt, setPrompt] = useState(initialImportPrompt), [limit, setLimit] = useState(initialImportLimit);
  const [preview, setPreview] = useState(null), [kind, setKind] = useState(''), [error, setError] = useState('');
  const { busy: copying, notice, copy } = useCopyText([client, workspaceId, connected, format, prompt], { exclusive: true });
  const writes = useSubmitEach({ scope: [client, workspaceId, connected] });
  const locked = () => writes.isPending('write'), busy = locked() ? kind : '';
  const promptReader = useRef(null), limitReader = useRef(null), picker = useRef(null), available = useRef(connected);
  available.current = connected;
  const readPrompt = () => { void promptReader.current?.read(); };
  useEffect(() => {
    const reader = createMemoryImportPromptReader(client, workspaceId, connected);
    promptReader.current = reader; setPreview(null); setError('');
    setPrompt(reader.snapshot()); reader.subscribe(setPrompt); void reader.read();
    return () => { promptReader.current = null; reader.dispose(); onBusy(false); };
  }, [client, workspaceId, connected]);
  useEffect(() => {
    const reader = createMemoryImportLimitReader(client, workspaceId, connected);
    limitReader.current = reader; setLimit(reader.snapshot()); reader.subscribe(setLimit); void reader.read();
    return () => { limitReader.current = null; reader.dispose(); };
  }, [client, workspaceId, connected]);
  const write = (busyKind, action) => writes.run('write', async controls => {
    setKind(busyKind); onBusy(true);
    try { await action(controls); }
    finally { if (controls.current()) onBusy(false); }
  });
  const changeFormat = value => {
    if (locked()) return;
    setFormat(value); setPreview(null); setError('');
  };
  const changeText = value => {
    if (locked()) return;
    setDrafts(current => ({ ...current, [format]: value })); setPreview(null); setError('');
  };
  const chooseFile = async event => {
    const file = event.target.files[0]; event.target.value = '';
    if (!file || !available.current) return;
    await write('file', async ({ current }) => {
      setPreview(null); setError('');
      try {
        if (format === 'list' && file.size > limit.bytes) { setError('文件太大'); return; }
        const value = await file.text();
        if (!current()) return;
        if (format === 'list' && new TextEncoder().encode(JSON.stringify({ format, text: value, dryRun: true })).byteLength > limit.bytes) {
          setError('文件太大'); return;
        }
        setDrafts(drafts => ({ ...drafts, [format]: value })); setFilenames(names => ({ ...names, [format]: file.name }));
      } catch {
        if (current()) setError('读不了这份文件，请重新选择。');
      }
    });
  };
  const run = async dryRun => {
    const text = drafts[format];
    if (!available.current || !text.trim()) return;
    if (!dryRun && (!preview || preview.imported || preview.format !== format || preview.text !== text)) return;
    await write(dryRun ? 'preview' : 'import', async ({ signal, current }) => {
      setError('');
      if (dryRun) setPreview(null);
      try {
        const result = await client.api(`/api/workspaces/${encodeURIComponent(workspaceId)}/memory/import`, { method: 'POST', body: { format, text, ...(dryRun ? { dryRun: true } : {}) }, signal });
        if (current()) setPreview({ result, format, text, imported: !dryRun });
      } catch (error) {
        if (current()) setError(memoryImportError(error, format));
      }
    });
  };
  const copyPrompt = () => {
    if (locked() || !prompt.text || !available.current) return;
    return copy(prompt.text, { fallback: '可以选中上面的提示词手动复制。' });
  };
  const disabled = !!busy || !connected;
  const canImport = preview && !preview.imported && preview.format === format && preview.text === drafts[format];
  return <div className="memory-import">
    <SegmentedControl aria-label="导入来源"><Button aria-pressed={format === 'list'} disabled={disabled} onClick={() => changeFormat('list')}>让原来的小机列清单</Button><Button aria-pressed={format === 'worldbook'} disabled={disabled} onClick={() => changeFormat('worldbook')}>酒馆世界书</Button></SegmentedControl>
    {format === 'list' ? <>
      <section className="memory-import-prompt"><h3>给原来的小机</h3>{prompt.loading ? <LoadingState>正在读取提示词…</LoadingState> : prompt.error ? <div className="memory-actions"><ErrorState>{prompt.error}</ErrorState><Button disabled={disabled} onClick={readPrompt}>重试提示词</Button></div> : <><Field as="textarea" id="memory-import-prompt" label="把这段提示词发给原来的小机" value={prompt.text} readOnly rows={8} /><div className="memory-actions"><Button disabled={disabled} busy={copying} onClick={copyPrompt}>复制</Button><CopyStatus>{notice}</CopyStatus></div></>}</section>
      <Field as="textarea" id="memory-import-list" label="贴回它列的清单" hint="一行一条。先预览，确认后才写进记忆库。" value={drafts.list} rows={8} disabled={disabled} onChange={event => changeText(event.target.value)} />
      <div className="memory-import-file"><input ref={picker} type="file" accept=".md,.txt,.json,.jsonl,text/markdown,text/plain,application/json,application/x-ndjson" hidden disabled={disabled || limit.loading || !!limit.error} aria-label="选择记忆清单文件" onChange={chooseFile} /><p>{filenames.list || '还没有选择清单文件'}</p><Button disabled={disabled || limit.loading || !!limit.error} busy={busy === 'file'} onClick={() => { if (!locked()) picker.current?.click(); }}>选择 .md / .txt / .json / .jsonl 文件</Button></div>
      {connected && limit.error && <div className="memory-actions"><ErrorState>{limit.error}</ErrorState><Button disabled={disabled} onClick={() => { void limitReader.current?.read({ reload: true }); }}>重试文件选择</Button></div>}
    </> : <div className="memory-import-file"><input ref={picker} type="file" accept=".json,application/json" hidden disabled={disabled} aria-label="选择世界书 JSON 文件" onChange={chooseFile} /><p>{filenames.worldbook || '还没有选择世界书'}</p><Button disabled={disabled} busy={busy === 'file'} onClick={() => { if (!locked()) picker.current?.click(); }}>选择 .json 文件</Button><p className="memory-help">支持酒馆世界书和角色卡里的世界书。先预览，不会直接入库。</p></div>}
    {!connected && format === 'worldbook' && <ErrorState>{memoryOffline}</ErrorState>}
    {error && <ErrorState>{error}</ErrorState>}
    <div className="memory-actions"><Button disabled={disabled || !drafts[format].trim()} busy={busy === 'preview'} onClick={() => run(true)}>预览</Button><Button variant="primary" disabled={disabled || !canImport} busy={busy === 'import'} onClick={() => run(false)}>导入</Button>{preview?.imported && <Button disabled={disabled} onClick={onOpenReview}>查看待审条目</Button>}</div>
    {preview && <MemoryImportResults result={preview.result} imported={preview.imported} />}
    {!preview && !drafts[format] && <p className="memory-help">{format === 'list' ? '把清单贴回来后，就可以先看看哪些会入库。' : '选择一份 .json 世界书后，就可以预览里面的条目。'}</p>}
  </div>;
}
