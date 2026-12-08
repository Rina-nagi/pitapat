import React, { useEffect, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import DeviceConnectionStatus from './DeviceConnectionStatus.jsx';
import { createOnboardingWorkspaceReader } from './onboardingReaders.js';

const factoryOrder = ['companion'];
export default function OnboardingWorkspace({ client, device, selected, onChoose, onBack, onRetry }) {
  const [workspaces, setWorkspaces] = useState(null), [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
  const [choice, setChoice] = useState(selected || '');
  useEffect(() => {
    setWorkspaces(null); setError('');
    if (device?.state !== 'ready') return;
    const reader = createOnboardingWorkspaceReader(client, device.id);
    reader.subscribe(({ data, error }) => {
      if (error) setError('读不到那台的工作区，请再试一次。');
      if (!data) return;
      const rows = [...data.workspaces].sort((a, b) => {
        const index = item => factoryOrder.includes(item.id) ? factoryOrder.indexOf(item.id) : factoryOrder.length;
        return index(a) - index(b);
      });
      setWorkspaces(rows);
      setChoice(previous => rows.some(item => item.id === previous) ? previous : rows.find(item => item.companion === true)?.id || '');
    });
    void reader.read(); return reader.dispose;
  }, [client, device, attempt]);
  const connected = device?.state === 'ready';
  return <><h1>选择主agent工作区</h1><p>设备：<b>{device?.name}</b>。</p>
    {!connected ? <ErrorState>连不上那台了</ErrorState> : error ? <ErrorState>{error}</ErrorState> : !workspaces ? <LoadingState>正在读取工作区…</LoadingState> : !workspaces.length ? <EmptyState>这台还没有工作区。</EmptyState> : <div className="onboarding-options">{workspaces.map(workspace => <Button variant="ghost" key={workspace.id} aria-pressed={choice === workspace.id} onClick={() => setChoice(workspace.id)}><span>{workspace.displayName || workspace.id}{workspace.id === 'companion' && <small>建议当主 agent</small>}</span></Button>)}</div>}
    <div className="onboarding-actions"><Button variant="primary" disabled={!connected || !workspaces?.some(item => item.id === choice)} onClick={() => onChoose(choice, workspaces.find(item => item.id === choice))}>继续，选模型</Button>{!connected ? <DeviceConnectionStatus device={device} onRetry={onRetry} retryLabel="再试一次" /> : error && <Button onClick={() => setAttempt(value => value + 1)}>再试一次</Button>}<Button variant="ghost" onClick={onBack}>换设备</Button></div></>;
}
