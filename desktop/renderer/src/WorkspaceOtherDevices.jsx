import React, { useEffect, useMemo, useState } from 'react';
import Button from './Button.jsx';
import WorkspaceCrossDeviceRelay from './WorkspaceCrossDeviceRelay.jsx';
import { LoadingState } from './StatusMessage.jsx';
import { createRetainedSelection } from './retainedSelection.js';
import { computeCopiedDevices, matchCandidateForWorkspace, resolveCopyContext, subscribeCandidates } from './mouseCopyStore.js';
import { jobDisplayError } from './mouseCopyJobs.js';
import './mouse-copy.css';

const EMPTY_ARRAY = [];

export default function WorkspaceOtherDevices({ workspace, client, devices, deviceClient, jobs = EMPTY_ARRAY, disabled, onOpenCopy, onSavingChange, autoFocusSection = false }) {
  const [contextState, setContextState] = useState({ data: null, loading: true });
  const [candidateMap, setCandidateMap] = useState({});
  const sectionRef = React.useRef(null);
  const depsRef = React.useRef({ devices, deviceClient });
  depsRef.current = { devices, deviceClient };
  const devicesKey = (devices || EMPTY_ARRAY).map(d => `${d.id}:${d.kind || ''}:${d.state || ''}:${d.name || ''}`).join('|');

  useEffect(() => {
    if (autoFocusSection && sectionRef.current?.scrollIntoView) sectionRef.current.scrollIntoView({ block: 'nearest' });
  }, [autoFocusSection]);

  useEffect(() => {
    if (!client?.api || !workspace?.id) return undefined;
    const store = createRetainedSelection({
      revision: () => client.revision?.() ?? 0,
      initial: { data: null },
      cacheLimit: 0,
      project: state => ({ data: state.data, loading: state.readingSelection !== null }),
    });
    const unsubscribe = store.subscribe(setContextState);
    store.select(`${client.deviceId}:${workspace.id}`, { reset: true });
    void store.run('other-devices-context', async ({ signal, readStep, commit }) => {
      const ctx = await readStep(() => resolveCopyContext({ client, devices: depsRef.current.devices, deviceClient: depsRef.current.deviceClient, signal }));
      commit(ctx);
    }, { replace: true, onError: (_err, { commit }) => commit({ role: 'home', selfName: client.device()?.name || '这台设备', peers: [], bodies: [] }) });
    return () => {
      unsubscribe();
      store.dispose();
    };
  }, [client, devicesKey, workspace?.id]);

  const context = contextState.data;
  const peers = context?.peers || EMPTY_ARRAY;

  useEffect(() => {
    setCandidateMap(current => (Object.keys(current).length ? {} : current));
    if (!context || !peers.length || !client?.api) return undefined;
    const handles = [];
    for (const peer of peers) {
      const directions = context.role === 'member' ? ['to_home', 'to_member'] : ['to_member'];
      for (const direction of directions) {
        handles.push(subscribeCandidates({
          client,
          device: peer.rosterDevice,
          direction,
          onUpdate: next => setCandidateMap(current => ({
            ...current,
            [peer.rosterDevice]: { ...(current[peer.rosterDevice] || {}), [direction]: next },
          })),
        }));
      }
    }
    return () => { for (const handle of handles) handle.unsubscribe(); };
  }, [client, context]);

  const candidateByPeer = useMemo(() => {
    const out = {};
    for (const [device, dirs] of Object.entries(candidateMap)) {
      out[device] = {
        to_home: dirs.to_home?.candidates || [],
        to_member: dirs.to_member?.candidates || [],
      };
    }
    return out;
  }, [candidateMap]);

  const pending = useMemo(() => Object.values(candidateMap).some(dirs => Object.values(dirs).some(entry => entry?.status === 'pending' || entry?.status === 'loading')), [candidateMap]);

  const copiedNames = useMemo(() => {
    if (!context) return [];
    return computeCopiedDevices({ workspace, role: context.role, peers, candidateByPeer, bodies: context.bodies });
  }, [context, workspace, peers, candidateByPeer]);

  const copyAvailability = useMemo(() => {
    if (!context || !peers.length) return { canCopy: false, reason: '还没有已加入的其他设备。' };
    if (pending) return { canCopy: true, reason: '' };
    const direction = context.role === 'member' ? 'to_home' : 'to_member';
    let selectable = false;
    let blockedReason = '';
    for (const peer of peers) {
      const list = candidateByPeer[peer.rosterDevice]?.[direction] || [];
      const hit = list.find(item => matchCandidateForWorkspace(item, workspace, direction));
      if (!hit) continue;
      if (hit.state === 'new' || hit.state === 'clash') selectable = true;
      else if (hit.state === 'blocked' && !blockedReason && hit.reason) blockedReason = hit.reason;
    }
    if (selectable) return { canCopy: true, reason: '' };
    if (copiedNames.length > 0) return { canCopy: false, reason: '这个工作区已复制到所有当前在线设备。' };
    if (blockedReason) return { canCopy: false, reason: blockedReason };
    return { canCopy: false, reason: '当前没有可复制到的目标设备。' };
  }, [context, peers, pending, candidateByPeer, workspace, copiedNames]);

  const relatedJobs = useMemo(() => jobs.filter(job => job.sourceWorkspaceId === workspace.id || job.workspace === workspace.id || (workspace.homeIdentity?.id && job.mouse === workspace.homeIdentity.id)), [jobs, workspace]);
  const runningJob = relatedJobs.find(job => job.state === 'running');
  const latestIssueJob = !runningJob ? relatedJobs.find(job => job.state === 'failed' || job.state === 'missing') : null;
  const selfName = context?.selfName || client?.device?.()?.name || '这台设备';

  return <section ref={sectionRef} className="workspace-other-devices" aria-labelledby="workspace-other-devices-title">
    <h3 id="workspace-other-devices-title">其他设备</h3>
    <div className="workspace-other-devices-current">
      <span>{selfName}</span>
      <span className="settings-note">这台</span>
    </div>
    {copiedNames.length > 0 && <p className="settings-note">已复制到：{copiedNames.join('、')}</p>}
    {pending && !copiedNames.length && <LoadingState>正在查询其他设备状态…</LoadingState>}
    {runningJob && <LoadingState>正在复制到{runningJob.destinationName || '其他设备'}…</LoadingState>}
    {latestIssueJob && <p className="settings-note">{jobDisplayError(latestIssueJob)}</p>}
    <WorkspaceCrossDeviceRelay key={`${client.deviceId}:${workspace.id}:${client.revision?.()}`} workspace={workspace} client={client} context={context} copiedNames={copiedNames} disabled={disabled} onSavingChange={onSavingChange} />
    <div className="workspace-other-devices-actions">
      <Button disabled={disabled || !onOpenCopy || (!copyAvailability.canCopy && !runningJob)} onClick={() => onOpenCopy?.({ workspaceId: workspace.id, trigger: 'workspace_settings' })}>复制到其他设备…</Button>
      {!copyAvailability.canCopy && copyAvailability.reason && !runningJob && <p className="settings-note">{copyAvailability.reason}</p>}
    </div>
  </section>;
}
