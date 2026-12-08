import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Button from './Button.jsx';
import CloseButton from './CloseButton.jsx';
import MouseCopyDialog from './MouseCopyDialog.jsx';
import WorkspaceOtherDevices from './WorkspaceOtherDevices.jsx';
import WorkspaceDocsConflict from './WorkspaceDocsConflict.jsx';
import { createMouseCopyJobsStore } from './mouseCopyJobs.js';
import { invalidateCandidates, matchCandidateForWorkspace } from './mouseCopyStore.js';
import './mouse-copy.css';

function formatDoneText(items) {
  const byDestination = new Map();
  for (const item of items) byDestination.set(item.destinationName, [...(byDestination.get(item.destinationName) || []), item]);
  const parts = [...byDestination].map(([destination, list]) => (list.length === 1
    ? `「${list[0].name}」工作区已复制到 ${destination}`
    : `「${list[0].name}」等 ${list.length} 个工作区已复制到 ${destination}`));
  return parts.length ? `${parts.join('；')}。` : '';
}

function localWorkspaceIdOf(job, workspaces) {
  if (job.landsHere) return job.workspaceId || null;
  if (job.sourceWorkspaceId) return job.sourceWorkspaceId;
  return workspaces.find(workspace => matchCandidateForWorkspace({ mouse: job.mouse }, workspace, 'to_home'))?.id || null;
}

export default function useMouseCopyHost({ client, devices, deviceClient, crew, onActivateDevice }) {
  const [settingsTarget, setSettingsTarget] = useState(null);
  const [docsKey, setDocsKey] = useState(0);
  const [copyRequest, setCopyRequest] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [doneBanner, setDoneBanner] = useState(null);
  const storeRef = useRef(null);
  const depsRef = useRef({ client, crew });
  depsRef.current = { client, crew };

  useEffect(() => {
    const store = createMouseCopyJobsStore({
      client,
      onJobDone: job => {
        invalidateCandidates(client.deviceId);
        depsRef.current.crew?.refreshCrew?.();
        const item = {
          name: job.displayName || job.mouse || job.workspace || '工作区',
          destinationName: job.destinationName || '另一台设备',
          workspaceId: localWorkspaceIdOf(job, depsRef.current.crew?.workspaces || []),
        };
        setDoneBanner(current => ({ items: current ? [...current.items, item] : [item] }));
      },
      onBatchSettled: batch => {
        if (batch.some(job => job.retryHubOnDone && job.state === 'done')) void depsRef.current.client?.bridge?.retryHub?.();
      },
    });
    storeRef.current = store;
    const unsubscribe = store.subscribe(setJobs);
    return () => {
      unsubscribe();
      storeRef.current = null;
      store.dispose();
    };
  }, [client]);

  const openCopy = useCallback(request => {
    onActivateDevice?.(client.deviceId);
    setCopyRequest(request || { trigger: 'manual' });
  }, [client.deviceId, onActivateDevice]);

  const openWorkspaceSettings = useCallback((id, options = {}) => {
    if (!id) { setSettingsTarget(null); return; }
    onActivateDevice?.(client.deviceId);
    setSettingsTarget({ id, focusOtherDevices: !!options.focusOtherDevices, section: options.section || null });
  }, [client.deviceId, onActivateDevice]);

  const closeWorkspaceSettings = useCallback(() => setSettingsTarget(null), []);

  const bannerWorkspaceId = useMemo(() => {
    const known = new Set(crew.workspaces.map(workspace => workspace.id));
    return doneBanner?.items.map(item => item.workspaceId).filter(id => known.has(id)).at(-1) || null;
  }, [doneBanner, crew.workspaces]);

  const openFromBanner = useCallback(() => {
    setDoneBanner(null);
    if (bannerWorkspaceId) openWorkspaceSettings(bannerWorkspaceId, { focusOtherDevices: true });
  }, [bannerWorkspaceId, openWorkspaceSettings]);

  const requestedWorkspace = useMemo(() => {
    if (!copyRequest?.workspaceId) return null;
    return crew.workspaces.find(item => item.id === copyRequest.workspaceId) || null;
  }, [copyRequest?.workspaceId, crew.workspaces]);

  const settingsExtras = (workspace, disabled) => ({
    docsKey,
    otherDevices: settings => <WorkspaceOtherDevices workspace={workspace} client={client} devices={devices} deviceClient={deviceClient} jobs={jobs} disabled={disabled || settings.disabled} onSavingChange={settings.onSavingChange} onOpenCopy={openCopy} autoFocusSection={!!settingsTarget?.focusOtherDevices} />,
    docsNotice: <WorkspaceDocsConflict client={client} workspaceId={workspace.id} devices={devices} disabled={disabled} onResolved={() => setDocsKey(value => value + 1)} />,
  });

  const notice = doneBanner ? <div className="live-notice mouse-copy-done-notice" role="status">
    <span>{formatDoneText(doneBanner.items)}</span>
    {bannerWorkspaceId && <Button variant="ghost" size="compact" onClick={openFromBanner}>工作区设置</Button>}
    <CloseButton aria-label="关闭复制完成提示" iconSize={12} onClick={() => setDoneBanner(null)} />
  </div> : null;

  const dialog = copyRequest && storeRef.current ? <MouseCopyDialog
    client={client}
    devices={devices}
    deviceClient={deviceClient}
    jobsStore={storeRef.current}
    jobs={jobs}
    request={copyRequest}
    workspace={requestedWorkspace}
    onClose={() => setCopyRequest(null)}
  /> : null;

  return {
    workspaceSettingsId: settingsTarget?.id || null,
    workspaceSettingsSection: settingsTarget?.section || null,
    openWorkspaceSettings,
    closeWorkspaceSettings,
    settingsExtras,
    openCopy,
    jobs,
    notice,
    dialog,
  };
}
