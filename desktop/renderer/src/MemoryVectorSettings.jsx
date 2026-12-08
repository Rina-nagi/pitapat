import React, { useEffect, useRef, useState } from 'react';
import { LoadingState, ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import { createMemoryVectorReader, memoryVectorRoute as route } from './memoryVectorReader.js';
import './memory-vector-settings.css';
import { holdComposingEnter } from './imeComposition.js';
const defaults = { baseUrl: 'https://api.siliconflow.cn/v1', embedModel: 'BAAI/bge-m3', rerankModel: 'BAAI/bge-reranker-v2-m3' };
const messages = {
  unauthorized: 'key 不对或没额度', unreachable: '连不上', timeout: '太慢没回',
  bad_response: '回的东西不对，地址或模型名可能填错了',
  key_file_unsafe: '存 key 的文件权限不对，App 没用它，重新填一次就好',
  invalid_request: '地址或模型名不对，请检查高级设置。',
  key_file_write_failed: 'key 文件存不进去，请检查 App 的文件权限后再试。',
};
const reason = (code, fallback) => Object.hasOwn(messages, code) ? messages[code] : fallback;

export default function MemoryVectorSettings({ id, client, connected, onBusy, onConfigured }) {
  const [settings, setSettings] = useState(null), [draft, setDraft] = useState(defaults), [apiKey, setApiKey] = useState('');
  const [advanced, setAdvanced] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [confirm, setConfirm] = useState(false);
  const session = useRef(null);
  const read = fill => {
    const scope = session.current;
    if (scope && !scope.busy) void scope.reader.read(fill);
  };
  useEffect(() => {
    const reader = createMemoryVectorReader(client, connected);
    const scope = { busy: false, controller: null, reader };
    session.current = scope;
    setSettings(null); setDraft(defaults); setApiKey(''); setError(''); setConfirm(false); setBusy(false); onConfigured?.(false);
    let shown = null;
    reader.subscribe(({ result, error }) => {
      if (error) setError(error);
      if (!result || result === shown) return;
      shown = result;
      const { settings: value, fill } = result;
      setSettings(value); onConfigured?.(value.configured);
      if (fill) setDraft({ baseUrl: value.baseUrl, embedModel: value.embedModel, rerankModel: value.rerankModel });
    });
    read(true);
    return () => { session.current = null; reader.dispose(); scope.controller?.abort(); if (scope.busy) onBusy?.(false); };
  }, [client, connected]);
  const write = async method => {
    const scope = session.current;
    if (!scope || !connected || !scope.reader.snapshot().result || scope.busy || (method === 'PUT' && !apiKey.trim())) return;
    scope.busy = true; scope.reader.pause(); scope.controller = new AbortController();
    setBusy(true); setError(''); onBusy?.(true);
    let saved;
    try {
      saved = await client.api(route, { method, signal: scope.controller.signal, ...(method === 'PUT' ? { body: { apiKey: apiKey.trim(), ...draft } } : {}) });
      if (session.current !== scope) return;
      setApiKey(''); setConfirm(false); scope.reader.acceptWrite(saved);
    } catch (failure) {
      if (session.current === scope) setError(reason(failure.code, method === 'DELETE' ? 'key 没删掉，请重试。' : '没有保存成功，请重试。'));
    } finally {
      scope.busy = false;
      if (session.current === scope) { setBusy(false); onBusy?.(false); if (!saved) read(false); }
    }
  };
  const change = (field, value) => { if (!session.current?.busy) setDraft(previous => ({ ...previous, [field]: value })); };
  const close = () => { if (!session.current?.busy) setConfirm(false); };
  const notice = error || (settings?.error ? reason(settings.error, '向量服务暂时用不了，请重新测试并保存。') : '');
  return <div className="memory-vector-settings" aria-label="向量 key 设置">
    {!connected ? <ErrorState>暂时连不上向量设置。</ErrorState> : <>
      {!settings ? (error ? <ErrorState>{error}</ErrorState> : <LoadingState>正在读取向量设置…</LoadingState>) : <>
        <p>配了更准：你说的话跟以前的事意思近，也能想起来。不配也能用，只靠触发词。</p>
        {settings.configured && <div className="memory-vector-status" role="status"><strong>已配好</strong><p>{settings.baseUrl}</p><p>向量已算 {settings.vectors.ready} 条 · 还差 {settings.vectors.missing} 条{settings.vectors.missing > 0 && !settings.error ? ' · 每 3 秒更新' : ''}</p></div>}
        <form onSubmit={event => { event.preventDefault(); void write('PUT'); }} onKeyDown={holdComposingEnter}>
          <Field id={`${id}-key`} label={settings.configured ? '换一把 key' : '向量 key'} type="password" autoComplete="off" spellCheck={false} autoCapitalize="none" value={apiKey} disabled={busy} onChange={event => { if (!session.current?.busy) setApiKey(event.target.value); }} />
          <Button variant="ghost" className="memory-vector-advanced-toggle" aria-expanded={advanced} aria-controls={`${id}-advanced`} disabled={busy} onClick={() => setAdvanced(!advanced)}>高级</Button>
          {advanced && <div className="memory-vector-advanced" id={`${id}-advanced`}>{[['baseUrl', '服务商地址'], ['embedModel', '向量模型'], ['rerankModel', '重排模型']].map(([field, label]) => <Field key={field} id={`${id}-${field}`} label={label} value={draft[field]} disabled={busy} spellCheck={false} onChange={event => change(field, event.target.value)} />)}</div>}
          <div className="memory-vector-actions"><Button type="submit" variant="primary" busy={busy && !confirm} disabled={!apiKey.trim() || busy}>测试并保存</Button>{settings.configured && <Button variant="ghost" disabled={busy} onClick={() => { setError(''); setConfirm(true); }}>删掉</Button>}<Button variant="ghost" disabled={busy} onClick={() => { setError(''); read(false); }}>刷新状态</Button></div>
          {busy && !confirm && <LoadingState>正在测试向量和重排，测通才保存…</LoadingState>}
        </form>
        {notice && !confirm && <ErrorState>{notice}</ErrorState>}
      </>}
      {!settings && error && <Button disabled={busy} onClick={() => { setError(''); read(true); }}>重试</Button>}
    </>}
    {confirm && <ConfirmDialog title="删掉向量 key？" titleId={`${id}-delete`} confirmLabel={busy ? '正在删掉…' : '删掉 key'} confirmDisabled={busy} cancelDisabled={busy} onCloseRequest={close} onConfirm={() => write('DELETE')}><p>之后不再算向量。记忆条目和已经算好的向量会保留，以后还能重新配。</p>{error && <ErrorState>{error}</ErrorState>}</ConfirmDialog>}
  </div>;
}
