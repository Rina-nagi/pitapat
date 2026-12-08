import React from 'react';
import Button from './Button.jsx';
import OnboardingDevice from './OnboardingDevice.jsx';
import OnboardingWorkspace from './OnboardingWorkspace.jsx';
import OnboardingModel from './OnboardingModel.jsx';
import OnboardingDocs from './OnboardingDocs.jsx';
import OnboardingBuild from './OnboardingBuild.jsx';
import OnboardingGuide from './OnboardingGuide.jsx';
import OnboardingVector from './OnboardingVector.jsx';
import { defaultHandoffMode } from './handoffModes.js';
import { initialOnboarding } from './onboardingProgress.js';
import './onboarding.css';

export default function Onboarding({ record, save, client, devices, source, deviceClient, onSelectDevice, onHome, onSettings, onLogin, notice, pendingResult, login, onReady, onTour, onFinish, onFullGuide }) {
  const device = devices.find(item => item.id === record.deviceId);
  const target = record.deviceId === client.deviceId ? client : deviceClient?.(record.deviceId);
  const change = patch => save({ ...record, ...patch });
  const back = () => save(initialOnboarding());
  const vector = (record.compactKind || defaultHandoffMode(record)) !== 'work';
  const step = { device: 1, workspace: 2, model: 3, docs: 4, build: 5, vector: 6, guide: vector ? 7 : 6 }[record.step];
  return <section className="onboarding" aria-label="首次使用引导"><header className="onboarding-heading"><p>{step} / {vector ? 8 : 7} · 设备 → 工作区 → 登录 → 说明书 → 主窗{vector ? ' → 向量 key' : ''} → 指南 → 第一句</p><Button variant="ghost" onClick={() => { change({ state: 'skipped' }); onHome(); }}>跳过引导</Button></header><div className="onboarding-body">
    {record.step === 'device' ? <OnboardingDevice devices={devices} source={source} deviceClient={deviceClient} onSelectDevice={onSelectDevice} onOpenMain={(id, windowId) => { if (windowId) change({ deviceId: id, mainWindowId: windowId }); onHome(); onSelectDevice(id, { name: 'conversation', windowId }); }} onChoose={deviceId => save({ ...initialOnboarding(), deviceId, step: 'workspace' })} /> : !device || !target ? <><h1>这台设备已不在清单里</h1><Button onClick={back}>重新选设备</Button></> : record.step === 'workspace' ? <OnboardingWorkspace key={device.id} client={target} device={device} selected={record.workspaceId} onRetry={source.retry} onBack={back} onChoose={(workspaceId, workspace) => change({ workspaceId, defaultCompactKind: defaultHandoffMode(workspace), compactKind: null, step: 'model', model: null, mainWindowId: '', mainAgent: 'pending', sessionRefresh: 'none' })} /> : record.step === 'model' ? <OnboardingModel key={device.id} client={target} device={device} workspaceId={record.workspaceId} notice={notice} pendingResult={pendingResult} onRetry={source.retry} onChoose={model => change({ model, step: 'docs' })} onLogin={provider => onLogin(target, provider)} onSettings={() => onSettings(device.id)} onBack={back} /> : record.step === 'docs' ? <OnboardingDocs key={`${device.id}:${record.workspaceId}`} record={record} client={target} device={device} devices={devices} deviceClient={deviceClient} save={save} /> : record.step === 'build' ? <OnboardingBuild key={`${device.id}:${record.workspaceId}`} record={record} client={target} device={device} login={login} onReady={onReady} save={save} /> : record.step === 'vector' ? <OnboardingVector key={device.id} record={record} client={target} device={device} save={save} onReady={onReady} /> : <OnboardingGuide record={record} client={target} device={device} save={save} onTour={onTour} onFinish={onFinish} onFullGuide={onFullGuide} />}
  </div></section>;
}
