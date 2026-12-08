import React, { useEffect, useMemo, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import { createRetainedSelection } from './retainedSelection.js';
import { matchCandidateForWorkspace, resolveCopyContext, subscribeCandidates } from './mouseCopyStore.js';
import { jobDisplayError } from './mouseCopyJobs.js';
import { useSubmit } from './useSubmit.js';
import './mouse-copy.css';

const EMPTY_ARRAY = [];

function candidateKey(direction, item) {
  return `${direction}:${direction === 'to_home' ? item.mouse : item.workspaceId}`;
}

function findJobForCandidate(jobs, device, direction, item) {
  for (let i = jobs.length - 1; i >= 0; i -= 1) {
    const job = jobs[i];
    if (job.device !== device || job.direction !== direction) continue;
    if (direction === 'to_home' && job.mouse === item.mouse) return job;
    if (direction === 'to_member' && job.workspace === item.workspaceId) return job;
  }
  return null;
}

function buildDirections({ role, selfName, peerName, filterWorkspace }) {
  if (filterWorkspace) {
    const direction = role === 'member' ? 'to_home' : 'to_member';
    return [{ direction, title: `${selfName} → ${peerName}`, subtitle: `只显示当前工作区「${filterWorkspace.displayName || filterWorkspace.id}」` }];
  }
  if (role === 'member') {
    return [
      { direction: 'to_home', title: `${selfName} → ${peerName}`, subtitle: '复制到主设备' },
      { direction: 'to_member', title: `${peerName} → ${selfName}`, subtitle: '复制到这台' },
    ];
  }
  return [
    { direction: 'to_member', title: `${selfName} → ${peerName}`, subtitle: `复制到${peerName}` },
    { direction: 'to_home', title: `${peerName} → ${selfName}`, subtitle: '复制到这台' },
  ];
}

function CandidateRow({ item, direction, peerName, entry, onToggle, onModeChange, onTargetChange, job, submitError, disabled }) {
  const key = candidateKey(direction, item);
  const selectable = item.state === 'new' || item.state === 'clash';
  const checked = selectable && !!entry?.checked;
  const clashes = Array.isArray(item.clashes) ? item.clashes : [];
  const mode = entry?.mode || 'keep_both';
  const target = entry?.target || clashes[0]?.workspaceId || '';
  const jobError = jobDisplayError(job);
  const stateLabel = item.state === 'home'
    ? '已在家中'
    : item.state === 'there'
      ? `已在${peerName}上`
      : item.state === 'blocked'
        ? (item.reason || '当前无法复制')
        : item.state === 'clash'
          ? `对方已有同名工作区${clashes.length ? `（${clashes.map(c => c.displayName || c.workspaceId).join('、')}）` : ''}`
          : (item.companion ? '陪伴工作区' : '工作区');

  return <li className={`mouse-copy-row${selectable ? '' : ' is-disabled'}`} data-state={item.state}>
    <label className="mouse-copy-check">
      <input type="checkbox" checked={checked} disabled={!selectable || disabled || job?.state === 'running'} onChange={event => onToggle(key, item, event.target.checked)} />
      <span className="mouse-copy-name">
        <strong>{item.displayName || item.mouse || item.workspaceId}</strong>
        <small>{stateLabel}</small>
      </span>
    </label>
    {checked && item.state === 'clash' && <div className="mouse-copy-clash" role="radiogroup" aria-label={`同名工作区「${item.displayName}」处理方式`}>
      <label className="mouse-copy-radio">
        <input type="radio" name={`mode-${key}`} value="keep_both" checked={mode === 'keep_both'} disabled={disabled} onChange={() => onModeChange(key, 'keep_both', null)} />
        <span>保留两个（单独放一份）</span>
      </label>
      <label className="mouse-copy-radio">
        <input type="radio" name={`mode-${key}`} value="overwrite" checked={mode === 'overwrite'} disabled={disabled || !clashes.length} onChange={() => onModeChange(key, 'overwrite', clashes[0]?.workspaceId || '')} />
        <span>覆盖已有工作区</span>
      </label>
      {mode === 'overwrite' && clashes.length > 1 && <Field as="select" id={`target-${key}`} label="要覆盖哪一个" value={target} disabled={disabled} onChange={event => onTargetChange(key, event.target.value)}>
        {clashes.map(clash => <option key={clash.workspaceId} value={clash.workspaceId}>{clash.displayName || clash.workspaceId}</option>)}
      </Field>}
    </div>}
    {job?.state === 'running' && <LoadingState>正在复制{job.step ? `（${job.step}）` : ''}…</LoadingState>}
    {job?.state === 'done' && <p className="mouse-copy-done-inline" role="status">已复制完成。</p>}
    {(submitError || jobError) && <ErrorState>{submitError || jobError}</ErrorState>}
  </li>;
}

function DirectionColumn({ column, channel, filterWorkspace, peer, picks, onToggle, onModeChange, onTargetChange, jobs, submitErrors, disabled, onRetry }) {
  const list = useMemo(() => {
    const raw = channel?.candidates || [];
    if (!filterWorkspace) return raw;
    return raw.filter(item => matchCandidateForWorkspace(item, filterWorkspace, column.direction));
  }, [channel?.candidates, filterWorkspace, column.direction]);

  return <section className="mouse-copy-column" aria-label={column.title}>
    <h3>{column.title}</h3>
    {channel?.status === 'pending' ? <LoadingState>正在向{peer.name}读取工作区清单…</LoadingState>
      : channel?.status === 'loading' ? <LoadingState>正在读取可复制的工作区…</LoadingState>
      : channel?.status === 'error' ? <div className="mouse-copy-column-retry"><ErrorState>{channel.error}</ErrorState><Button size="compact" onClick={onRetry}>重试</Button></div>
      : !list.length ? <EmptyState>{filterWorkspace ? '当前工作区不在这份可复制清单里。' : '这一边没有可复制的工作区。'}</EmptyState>
      : <ul className="mouse-copy-list">{list.map(item => {
        const key = candidateKey(column.direction, item);
        return <CandidateRow key={key} item={item} direction={column.direction} peerName={peer.name} entry={picks[key]} onToggle={onToggle} onModeChange={onModeChange} onTargetChange={onTargetChange} job={findJobForCandidate(jobs, peer.rosterDevice, column.direction, item)} submitError={submitErrors[key]} disabled={disabled} />;
      })}</ul>}
  </section>;
}

function ActiveJobsBar({ jobs, onDismiss }) {
  const visible = jobs.filter(job => job.state === 'running' || job.state === 'failed' || job.state === 'missing');
  if (!visible.length) return null;
  return <section className="mouse-copy-jobs" aria-label="复制任务状态">
    <h3>正在进行的复制</h3>
    <ul>{visible.map(job => <li key={job.id} className="mouse-copy-job-item">
      <div className="mouse-copy-job-main">
        <strong>{job.displayName || job.mouse || job.workspace || job.id}</strong>
        {job.state === 'running' && <LoadingState>正在复制{job.step ? `（${job.step}）` : ''}…</LoadingState>}
        {(job.state === 'failed' || job.state === 'missing') && <ErrorState>{jobDisplayError(job)}</ErrorState>}
      </div>
      {job.state !== 'running' && <Button variant="ghost" size="compact" onClick={() => onDismiss(job.id)}>知道了</Button>}
    </li>)}</ul>
  </section>;
}

export default function MouseCopyDialog({ client, devices, deviceClient, jobsStore, jobs = EMPTY_ARRAY, request, workspace, onClose }) {
  const [contextState, setContextState] = useState({ data: null, loading: true, error: '' });
  const [selectedPeerId, setSelectedPeerId] = useState('');
  const [channels, setChannels] = useState({});
  const [picks, setPicks] = useState({});
  const [submitErrors, setSubmitErrors] = useState({});
  const [confirmOverwrite, setConfirmOverwrite] = useState(null);
  const [contextRound, setContextRound] = useState(0);
  const copySubmit = useSubmit({ errorText: err => err?.message || '发起复制失败。' });
  const submitting = copySubmit.pending;
  const subscriptionsRef = useRef({});
  const contextStoreRef = useRef(null);
  const depsRef = useRef({ devices, deviceClient });
  depsRef.current = { devices, deviceClient };
  const devicesKey = (devices || EMPTY_ARRAY).map(d => `${d.id}:${d.kind || ''}:${d.state || ''}:${d.name || ''}`).join('|');

  useEffect(() => {
    const store = createRetainedSelection({
      revision: () => client.revision?.() ?? 0,
      initial: { data: null, error: '' },
      cacheLimit: 0,
      project: state => ({ data: state.data, loading: state.readingSelection !== null, error: state.error || '' }),
    });
    contextStoreRef.current = store;
    const unsubscribe = store.subscribe(setContextState);
    store.select(`${client.deviceId}:${request?.targetDeviceId || ''}`, { reset: true });
    let retryTimer = null;
    let attempts = 0;
    const load = () => store.run('copy-context', async ({ signal, readStep, commit }) => {
      const ctx = await readStep(() => resolveCopyContext({
        client,
        devices: depsRef.current.devices,
        deviceClient: depsRef.current.deviceClient,
        targetDeviceId: request?.targetDeviceId || null,
        peerNameHint: request?.peerName || '',
        signal,
      }));
      const keepWaiting = !!ctx.pendingTarget && attempts < 8;
      commit({ ...ctx, waitExpired: !!ctx.pendingTarget && !keepWaiting }, { error: '' });
      if (keepWaiting) {
        attempts += 1;
        retryTimer = setTimeout(() => { void load(); }, 1500);
      }
    }, {
      replace: true,
      onError: (error, { publish }) => publish({ error: error?.message || '读不到可复制的设备清单。' }),
    });
    void load();
    return () => {
      clearTimeout(retryTimer);
      unsubscribe();
      contextStoreRef.current = null;
      store.dispose();
    };
  }, [client, devicesKey, request?.targetDeviceId, request?.peerName, contextRound]);

  const context = contextState.data;
  const peers = context?.peers || EMPTY_ARRAY;
  const activePeer = useMemo(() => {
    if (!peers.length) return null;
    if (selectedPeerId) {
      const chosen = peers.find(item => item.rosterDevice === selectedPeerId || item.id === selectedPeerId);
      if (chosen) return chosen;
    }
    return peers[0];
  }, [peers, selectedPeerId]);

  const columns = useMemo(() => {
    if (!context || !activePeer) return EMPTY_ARRAY;
    return buildDirections({ role: context.role, selfName: context.selfName, peerName: activePeer.name, filterWorkspace: workspace || null });
  }, [context, activePeer, workspace]);

  const directionKey = columns.map(column => column.direction).join(',');

  useEffect(() => {
    setPicks(current => (Object.keys(current).length ? {} : current));
    setSubmitErrors(current => (Object.keys(current).length ? {} : current));
    setChannels(current => (Object.keys(current).length ? {} : current));
    if (!activePeer || !directionKey) return undefined;
    const handles = {};
    for (const direction of directionKey.split(',')) {
      handles[direction] = subscribeCandidates({
        client,
        device: activePeer.rosterDevice,
        direction,
        onUpdate: next => setChannels(current => ({ ...current, [direction]: next })),
      });
    }
    subscriptionsRef.current = handles;
    return () => {
      for (const handle of Object.values(handles)) handle.unsubscribe();
      subscriptionsRef.current = {};
    };
  }, [client, activePeer?.rosterDevice, directionKey]);

  const togglePick = (key, item, checked) => {
    setSubmitErrors(current => { const next = { ...current }; delete next[key]; return next; });
    setPicks(current => ({
      ...current,
      [key]: { checked, mode: current[key]?.mode || 'keep_both', target: current[key]?.target || item.clashes?.[0]?.workspaceId || null },
    }));
  };

  const changeMode = (key, mode, target) => setPicks(current => ({ ...current, [key]: { ...(current[key] || { checked: true }), mode, target } }));
  const changeTarget = (key, target) => setPicks(current => ({ ...current, [key]: { ...(current[key] || { checked: true, mode: 'overwrite' }), target } }));

  const selectedItems = useMemo(() => {
    if (!activePeer) return [];
    const list = [];
    for (const column of columns) {
      const landsHere = (context.role === 'home') === (column.direction === 'to_home');
      const candidates = channels[column.direction]?.candidates || [];
      for (const item of candidates) {
        if (workspace && !matchCandidateForWorkspace(item, workspace, column.direction)) continue;
        if (item.state !== 'new' && item.state !== 'clash') continue;
        const key = candidateKey(column.direction, item);
        const pick = picks[key];
        if (!pick?.checked) continue;
        const mode = item.state === 'clash' ? (pick.mode || 'keep_both') : 'new';
        const target = mode === 'overwrite' ? (pick.target || item.clashes?.[0]?.workspaceId || null) : null;
        const targetName = mode === 'overwrite' ? (item.clashes?.find(c => c.workspaceId === target)?.displayName || target || item.displayName) : null;
        list.push({
          key,
          direction: column.direction,
          device: activePeer.rosterDevice,
          mouse: item.mouse,
          workspace: item.workspaceId,
          sourceWorkspaceId: landsHere ? null : (workspace?.id || item.workspaceId || null),
          landsHere,
          destinationName: landsHere ? context.selfName : activePeer.name,
          displayName: item.displayName || item.mouse || item.workspaceId,
          mode,
          target,
          targetName,
        });
      }
    }
    return list;
  }, [context, activePeer, columns, channels, picks, workspace]);

  const executeCopy = items => {
    if (!items.length || !activePeer) return;
    void copySubmit.run(
      () => jobsStore.startBatch(items, { retryHubOnDone: request?.retryHubOnDone === true }),
      {
        onSuccess: results => {
          const nextErrors = {};
          const succeededKeys = new Set();
          for (const result of results) {
            if (result.ok) succeededKeys.add(result.key);
            else nextErrors[result.key] = result.message;
          }
          setSubmitErrors(current => ({ ...current, ...nextErrors }));
          setPicks(current => {
            const next = { ...current };
            for (const key of succeededKeys) delete next[key];
            return next;
          });
        },
      },
    );
  };

  const handleStartCopy = () => {
    const overwrites = selectedItems.filter(item => item.mode === 'overwrite');
    if (overwrites.length > 0) {
      setConfirmOverwrite(overwrites);
      return;
    }
    void executeCopy(selectedItems);
  };

  const hasRunning = jobs.some(job => job.state === 'running');
  const intro = request?.trigger === 'joined' && activePeer
    ? `${activePeer.name}已加入。两边各自有、另一边没有的工作区如下。`
    : request?.trigger === 'archive_move' && context
      ? `处理${context.selfName}加入家时未能搬进家的工作区；复制完成后会马上重新搬迁原话。`
      : null;

  return <><Dialog className="mouse-copy-dialog" title="将哪些工作区复制到其他设备？" titleId="mouse-copy-title" closeLabel="关闭复制工作区" onCloseRequest={onClose} actions={<><Button onClick={onClose}>{hasRunning ? '在后台继续并关闭' : '暂不复制'}</Button><Button variant="primary" disabled={selectedItems.length === 0 || submitting || !activePeer} busy={submitting} onClick={handleStartCopy}>复制{selectedItems.length > 0 ? `（${selectedItems.length}）` : ''}</Button></>}>
    {intro && <p className="mouse-copy-intro">{intro}</p>}
    <ActiveJobsBar jobs={jobs} onDismiss={id => jobsStore.dismiss(id)} />
    {contextState.loading && !context ? <LoadingState>正在读取已连接的设备…</LoadingState>
      : contextState.error ? <ErrorState>{contextState.error}</ErrorState>
      : !activePeer && context?.pendingTarget ? (context.waitExpired
        ? <div className="mouse-copy-column-retry"><ErrorState>{context.pendingTarget.name}还没连上家，读不到它的工作区清单。</ErrorState><Button size="compact" onClick={() => setContextRound(value => value + 1)}>重试</Button></div>
        : <LoadingState>正在等{context.pendingTarget.name}连上家并读取工作区清单…</LoadingState>)
      : !activePeer ? <EmptyState>当前没有可复制的其他已加入设备。</EmptyState>
      : <>
        {context.role === 'home' && peers.length > 1 && !request?.targetDeviceId && <Field as="select" id="mouse-copy-peer" label="目标设备" value={activePeer.rosterDevice} onChange={event => setSelectedPeerId(event.target.value)}>
          {peers.map(peer => <option key={peer.rosterDevice} value={peer.rosterDevice}>{peer.name}</option>)}
        </Field>}
        <div className={`mouse-copy-columns${columns.length === 1 ? ' is-single' : ''}`}>
          {columns.map(column => <DirectionColumn key={column.direction} column={column} channel={channels[column.direction]} filterWorkspace={workspace || null} peer={activePeer} picks={picks} onToggle={togglePick} onModeChange={changeMode} onTargetChange={changeTarget} jobs={jobs} submitErrors={submitErrors} disabled={submitting} onRetry={() => subscriptionsRef.current[column.direction]?.refresh()} />)}
        </div>
      </>}
    <p className="mouse-copy-notice">仅复制人格设定、工作手册和技能，不包含项目代码</p>
    <p className="settings-note">默认不勾。也可以以后在「工作区设置 → 基本信息 → 其他设备」里再复制。</p>
  </Dialog>{confirmOverwrite && <ConfirmDialog title="确认覆盖已有工作区？" titleId="mouse-copy-overwrite-title" confirmLabel="确认覆盖并复制" confirmDisabled={submitting} onConfirm={() => { const items = selectedItems; setConfirmOverwrite(null); void executeCopy(items); }} onCloseRequest={() => setConfirmOverwrite(null)}>
    <p>以下工作区的人格设定、工作手册和技能将被覆盖，原有版本不会保留：</p>
    <ul className="mouse-copy-overwrite-list">{confirmOverwrite.map(item => <li key={item.key}><strong>{item.targetName || item.displayName}</strong></li>)}</ul>
    <p className="settings-note">如不想覆盖，请点取消并改选「保留两个」。</p>
  </ConfirmDialog>}</>;
}
