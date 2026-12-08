import React, { useEffect, useRef, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import Dialog from './Dialog.jsx';
import { docParts, partState, readDocs, docsError, mainAgentSummary } from './workspaceDocs.js';
import { onboardingProgress } from './onboardingProgress.js';
import { providerNames } from './LoginFlow.js';
import WakeFiles from './WakeFiles.jsx';
import { saveWakeFiles, wakeFilesError } from './wakeFiles.js';
import { providerWakeItems } from '../../../kit/launch-options.mjs';
import HandoffModeSelector from './HandoffModeSelector.jsx';
import { defaultHandoffMode, handoffModes } from './handoffModes.js';
import { useSubmit } from './useSubmit.js';
import { mainWindowsAmong } from './sideDirectory.js';

export default function OnboardingBuild({ record, client, device, login, onReady, save }) {
  const [docs, setDocs] = useState(null), [main, setMain] = useState(null), [other, setOther] = useState(null), [workspace, setWorkspace] = useState(null);
  const { pending: busy, error, setError, run } = useSubmit({ errorText: error => current() ? error.message || '后台没连上，请重试。' : null });
  const mounted = useRef(false);
  const [wakeError, setWakeError] = useState(''), [wakeItems, setWakeItems] = useState(null);
  const originalWakeItems = useRef([]);
  const compactKind = record.compactKind || defaultHandoffMode(workspace || record);
  const [wakeSupported, setWakeSupported] = useState(() => providerWakeItems(record.model.provider));
  const current = () => {
    const value = onboardingProgress.read();
    return mounted.current && value?.state === 'active' && value.step === 'build' && value.deviceId === client.deviceId && value.workspaceId === record.workspaceId ? value : null;
  };
  const readMain = async () => {
    const [{ workspaces }, windows, { sides }] = await Promise.all([client.api('/api/workspaces'), client.api('/api/agents/status'), client.api('/api/side-windows')]);
    const workspace = workspaces.find(item => item.id === record.workspaceId);
    if (!workspace) throw Error('工作区没了，请回去重新选。');
    const ids = await mainWindowsAmong(client.api, workspace.windows, sides);
    if (ids.length > 1) throw Error('这个工作区有两扇主窗，无法确定该用哪一扇。请先处理已有窗口。');
    if (ids.length && !windows[ids[0]]) throw Error('还没读到已有主窗的状态，请重读，不要再建。');
    const value = current();
    if (!value) return null;
    if (value.mainWindowId && value.mainWindowId !== ids[0]) save({ ...value, mainWindowId: '', mainAgent: 'pending', sessionRefresh: 'none', sessionBefore: '', wakeStatus: value.wakeItems?.length ? 'pending' : 'none' });
    setWorkspace(workspace);
    setMain(ids[0] || '');
    return { id: ids[0] || '', workspaces, workspace };
  };
  const load = async () => {
    setError(''); setDocs(null); setMain(null); setWorkspace(null); setWakeItems(null);
    try {
      const [snapshot, found] = await Promise.all([readDocs(client, record.workspaceId), readMain()]);
      if (!found || !current()) return;
      const seat = found.id ? await client.api(`/api/agents/${encodeURIComponent(found.id)}/seat`) : null;
      if (!current()) return;
      const canWake = typeof seat?.capabilities?.wakeItems === 'boolean' ? seat.capabilities.wakeItems : providerWakeItems(record.model.provider);
      setWakeSupported(canWake);
      if (!current().compactKind) save({ ...current(), defaultCompactKind: defaultHandoffMode(found.workspace), compactKind: seat?.compactKind || defaultHandoffMode(found.workspace) });
      const existing = canWake ? seat?.wakeItems || [] : [];
      const draft = canWake ? current().wakeItems : [];
      originalWakeItems.current = existing.filter(item => !draft.some(value => item.mode === 'file' && value.path === item.path));
      setWakeItems([...originalWakeItems.current, ...draft]); setDocs(snapshot);
    } catch (error) { if (current()) setError(docsError(error.status ? error : { status: 400, message: error.message })); }
  };
  useEffect(() => { mounted.current = true; void load(); return () => { mounted.current = false; }; }, [client, record.workspaceId]);
  const changeWakeItems = items => {
    if (!current() || busy || wakeItems === null) return;
    if (items.length === wakeItems.length && items.every((item, index) => item === wakeItems[index])) return;
    setWakeItems(items); setWakeError('');
    save({ ...current(), wakeItems: items.filter(item => item.mode === 'file' && !originalWakeItems.current.includes(item)), wakeStatus: 'pending' });
  };
  const complete = async choice => {
    setWakeError(''); setOther(null);
    let found = await readMain();
    if (!found || !current()) return;
    if (!found.id) {
      const result = await login.build(client, current().model, '');
      if (!current() || !result) return;
      if (result.wakeError) { setWakeError(result.wakeError); return; }
      found = await readMain();
      if (!found?.id) throw Error('建窗结果还没读到，请重读，不要再建一次。');
    }
    const confirmed = await login.confirm(client, found.id, current().model);
    if (!current() || !confirmed) return;
    if (confirmed.replace) {
      const replaced = await login.build(client, current().model, found.id);
      if (!current() || !replaced?.id) return;
    }
    const selected = await client.api('/api/main-agent');
    if (!current()) return;
    if (selected.problem === 'ambiguous') throw Error('主 agent 工作区有两扇主窗，无法确定。请先处理已有窗口。');
    if (selected.problem && !['missing', 'no_window', 'unknown_workspace'].includes(selected.problem)) throw Error(`主 agent 设置读不到：${selected.problem}`);
    if (selected.workspace && selected.workspace !== record.workspaceId && current().mainAgent !== 'kept' && !choice) {
      setOther({ workspace: selected.workspace, name: found.workspaces.find(item => item.id === selected.workspace)?.displayName || selected.workspace }); return;
    }
    if (choice?.workspace && choice.workspace !== selected.workspace) {
      throw Error('主 agent 已经变了，请再试一次，重新确认。');
    }
    if (choice?.keep || current().mainAgent === 'kept') save({ ...current(), mainAgent: 'kept' });
    else if (current().mainAgent !== 'set' || selected.workspace !== record.workspaceId || selected.problem) {
      const result = await client.api('/api/main-agent', { method: 'PUT', body: { workspace: record.workspaceId } });
      if (!current()) return;
      if (result.problem) throw Error(`主 agent 还没准备好：${result.problem}`);
      save({ ...current(), mainAgent: 'set' });
    }
    const id = current().mainWindowId;
    if (wakeSupported && current().wakeStatus === 'pending') {
      try { await saveWakeFiles(client, id, wakeItems); }
      catch (error) { if (current()) setWakeError(wakeFilesError(error)); return; }
      if (!current()) return;
      save({ ...current(), wakeStatus: 'saved', sessionRefresh: 'pending', sessionBefore: '' });
    }
    if (current().sessionRefresh === 'pending') {
      const sessions = await client.api(`/api/agents/${encodeURIComponent(id)}/sessions`);
      if (!current()) return;
      save({ ...current(), sessionRefresh: 'requested', sessionBefore: sessions.currentLocalSessionId || '' });
      try { await client.api(`/api/agents/${encodeURIComponent(id)}/session/new`, { method: 'POST', body: {} }); }
      catch (error) {
        if (current() && error.code === 'agent_busy') save({ ...current(), sessionRefresh: 'pending' });
        throw error;
      }
      if (!current()) return;
      save({ ...current(), sessionRefresh: 'done' });
    } else if (current().sessionRefresh === 'requested') {
      const sessions = await client.api(`/api/agents/${encodeURIComponent(id)}/sessions`);
      if (!current()) return;
      if (!sessions.currentLocalSessionId || sessions.currentLocalSessionId === current().sessionBefore) throw Error('还不能确认新会话的结果。请重读结果，不重复换会话。');
      save({ ...current(), sessionRefresh: 'done' });
    }
    return current();
  };
  const submit = choice => current() && run(() => complete(choice), { onSuccess: result => {
    if (!result) return;
    const step = result.compactKind === 'work' ? 'guide' : 'vector';
    save({ ...result, step, guide: 'receipt', tourStep: 1 });
    if (step === 'guide') onReady();
  } });
  const name = providerNames[record.model.provider] || record.model.provider;
  return <section className="onboarding-build">
    <h1>建你的主窗口</h1><p>{device.name} / {record.workspaceId} · {name} / 默认型号</p>
    {docs && <div className="onboarding-doc-summary">{docParts.map(part => <p key={part.key}><b>{part.title}</b> · {part.key === 'mainAgent' ? mainAgentSummary(docs, record.workspaceId) : partState(docs, part).label}</p>)}</div>}
    <HandoffModeSelector id="onboarding-compact-kind" label="交接模式" options={handoffModes} value={compactKind} disabled={busy || !docs || main === null || !!login.pendingResult} onChange={value => { if (busy || !current()) return; save({ ...current(), compactKind: value }); }} />
    {wakeSupported && <WakeFiles client={client} workspaceId={record.workspaceId} items={wakeItems || []} disabled={busy || wakeItems === null || !!login.pendingResult} error={wakeError} onChange={changeWakeItems} onSkip={() => changeWakeItems(wakeItems.filter(item => originalWakeItems.current.includes(item)))} />}
    {wakeSupported && <p className="onboarding-note">只给这个主窗。以后可在窗口设置里改；这里不设置岗位副窗的开窗注入。</p>}
    {main && <p>已有主窗，接着用，不重复创建。</p>}
    {error && <ErrorState>{error}</ErrorState>}
    <div className="onboarding-actions"><Button variant="primary" busy={busy} disabled={!docs || main === null || !!login.pendingResult} onClick={() => submit(null)}>{error ? '再试一次' : main ? '使用这个主窗，继续' : '建立主窗'}</Button><Button disabled={busy} onClick={() => save({ ...record, step: 'docs' })}>回去改说明书</Button>{(!docs || main === null) && <Button disabled={busy} onClick={load}>重新读取</Button>}</div>
    {other && <Dialog title={`现在主 agent 是 ${other.name}，换成 ${record.workspaceId} 吗？`} titleId="onboarding-main-agent" onCloseRequest={() => setOther(null)} actions={<><Button variant="primary" onClick={() => submit({ workspace: other.workspace })}>换成这个工作区</Button><Button onClick={() => submit({ workspace: other.workspace, keep: true })}>不换，继续</Button><Button onClick={() => setOther(null)}>回去</Button></>}><p>这只改变主 agent 的选择，不删除已有窗口。</p></Dialog>}
  </section>;
}
