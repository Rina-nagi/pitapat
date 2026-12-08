import React, { useRef, useState } from 'react';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import DeviceConnectionStatus from './DeviceConnectionStatus.jsx';
import { connectionProgress, deviceOperationError } from './deviceConnection.js';
import OnboardingTailscale from './OnboardingTailscale.jsx';
import DeviceLinkForm from './DeviceLinkForm.jsx';
import RemoteBackendInstall from './RemoteBackendInstall.jsx';
import { useSubmit } from './useSubmit.js';
import openableMainWindow from './openableMainWindow.js';

const failureTitles = { needs_key: '需要密码', unknown_host: '第一次连接这台设备', unresolved: '连不上那台设备', unreachable: '连不上那台设备', dropped: '连不上那台设备', no_backend: '那台还没有安装后台' };

export default function OnboardingDevice({ devices, source, deviceClient, onOpenMain, onSelectDevice, onChoose }) {
  const [screen, setScreen] = useState('device'), [target, setTarget] = useState(''), [id, setId] = useState('');
  const { pending: busy, error, run } = useSubmit({ errorText: deviceOperationError });
  const created = useRef(new Map());
  const device = devices.find(value => value.id === id), local = devices.find(value => value.kind === 'local');
  for (const item of devices) if (item.state === 'ready' && created.current.has(item.id)) created.current.set(item.id, true);
  const connect = (sshTarget, name) => run(async () => {
    const before = new Set(source.devices().map(value => value.id));
    const value = await source.add({ sshTarget: sshTarget.trim(), name: name || sshTarget.trim() });
    if (!before.has(value.id)) created.current.set(value.id, value.state === 'ready' || source.devices().some(item => item.id === value.id && item.state === 'ready'));
    return value.id;
  }, { onSuccess: id => { setId(id); setScreen('connection'); } });
  const leave = next => run(async () => {
    const current = source.devices().find(value => value.id === id);
    if (current && created.current.get(id) === false && current.state !== 'ready') await source.remove(id);
    created.current.delete(id);
  }, { onSuccess: () => { setId(''); next(); } });
  const useLocal = () => leave(() => { if (local?.state === 'ready') onChoose(local.id); else setScreen('device'); });
  const mainWindowOf = async value => value?.kind === 'link' && value.state === 'ready' ? openableMainWindow(deviceClient(value.id)) : null;
  const pick = (value, otherwise) => run(async () => mainWindowOf(value), { onSuccess: windowId => { if (windowId) onOpenMain(value.id, windowId); else otherwise(); } });
  const bridge = source.localBridge?.('local');
  return <>{error && <ErrorState>{error}</ErrorState>}
    {screen === 'device' && <><h1>主 agent 住在哪台设备？</h1><p>它会在选中的设备上读文件、使用模型和带着岗位干活。</p><div className="onboarding-local"><Button disabled={busy || local?.state !== 'ready'} onClick={useLocal}>就这台电脑</Button></div>{local?.state !== 'ready' && <p role="status">这台电脑还没连好，连上以后再继续。</p>}{bridge?.joinDeviceLink && <><h2>主 agent 住在另一台</h2><p>那台开着桌面 App，也可以成为主设备。</p><Button variant="primary" disabled={busy} onClick={() => setScreen('link')}>关联到主设备</Button><p className="onboarding-note">先到主设备「设备 → 关联一台设备」复制完整关联码。</p></>}<Button variant="ghost" onClick={() => setScreen('remote')}>另一台设备（服务器等） →</Button><p className="onboarding-note">这是选主 agent 的位置，不是把本机文件自动搬到远端。</p>{devices.filter(item => item.kind !== 'local').map(item => <div key={item.id}><Button variant="ghost" disabled={busy} onClick={() => pick(item, () => { setId(item.id); setScreen('connection'); })}>{item.name} · {item.state === 'ready' ? '已连接' : '未连接'}</Button></div>)}</>}
    {screen === 'link' && <DeviceLinkForm bridge={bridge} devices={devices} source={source} deviceClient={deviceClient} onOpenMain={onOpenMain} onClose={() => setScreen('device')} />}
    {screen === 'remote' && <><h1>连接另一台设备</h1><p>先用 Tailscale 或 SSH 连上那台。那台还没有后台的话，App 可以替你装。</p><p>安装到那台这个用户自己的家里，不用你找下载页、手敲启动命令。</p><p className="onboarding-note">两种方式都先连接，核实那台的情况，再由你点「替我装上」。这里只替 Intel / AMD 的 Linux 机器安装。那台有屏幕、已经开着桌面 App？仍可返回上页，用「关联到主设备」那条路。</p><div className="onboarding-actions"><Button variant="primary" onClick={() => setScreen('tailscale')}>两台都在 Tailscale 里</Button><Button onClick={() => setScreen('ssh')}>输入 SSH 地址</Button><Button variant="ghost" disabled={busy} onClick={() => leave(() => setScreen('device'))}>返回</Button></div></>}
    {screen === 'tailscale' && <OnboardingTailscale source={source} busy={busy} onConnect={connect} onSsh={value => { setTarget(value); setScreen('ssh'); }} onBack={() => setScreen('remote')} />}
    {screen === 'ssh' && <><h1>用 SSH 接入另一台</h1><form onSubmit={event => { event.preventDefault(); if (target.trim()) connect(target); }}><Field id="onboarding-ssh" label="SSH 地址" value={target} disabled={busy} onChange={event => setTarget(event.target.value)} placeholder="user@server.example" /><p className="onboarding-note">填平时敲在 ssh 后面的地址。不在这里收密码或私钥。</p><div className="onboarding-actions"><Button variant="primary" type="submit" busy={busy} disabled={!target.trim()}>连接</Button><Button variant="ghost" disabled={busy} onClick={() => leave(() => setScreen('remote'))}>返回</Button></div></form></>}
    {screen === 'connection' && <><h1>{device?.install?.progress ? `正在替 ${device.name} 装后台` : device?.state === 'ready' ? '远端服务器已连接' : failureTitles[device?.reason] || (device?.state === 'connecting' ? '正在连接那台设备' : '设备还没有连好')}</h1><p>{device?.name || <LoadingState as="span">正在读取设备…</LoadingState>}</p><section className="device-connect-progress" aria-label="连接进度" aria-live="polite"><ol>{connectionProgress(device).map(step => <li key={step.text} data-state={step.state}><span aria-label={{ done: '完成', failed: '失败', current: '进行中', waiting: '等待' }[step.state]}>{step.state === 'done' ? '✓' : step.state === 'failed' ? '×' : '·'}</span>{step.text}</li>)}</ol>{!device?.install?.progress && <DeviceConnectionStatus device={device} onRetry={source.retry} expanded retryLabel="处理后重试" />}</section>
      <RemoteBackendInstall device={device} client={deviceClient?.(id)} bridge={deviceClient?.(id)?.bridge} onOpenTerminal={command => onSelectDevice(id, { name: 'device-terminal', terminalInput: command })} onOpenSettings={() => onSelectDevice(id, 'settings')} />
      {['unresolved', 'unreachable', 'dropped'].includes(device?.reason) && <p>地址不可达或连接超时。检查地址、Tailscale 是否在线、网络与 SSH 服务，再试。</p>}
      {!device?.install?.progress && <div className="onboarding-actions">{device?.state === 'ready' ? <><Button variant="primary" disabled={busy} onClick={() => pick(device, () => onChoose(device.id))}>继续，选那台的工作区</Button><Button variant="ghost" disabled={busy} onClick={() => leave(() => setScreen('device'))}>重新选设备</Button></> : <><Button disabled={busy || local?.state !== 'ready'} onClick={useLocal}>改用本机</Button><Button variant="ghost" disabled={busy} onClick={() => leave(() => setScreen('ssh'))}>返回</Button></>}</div>}</>}
  </>;
}
