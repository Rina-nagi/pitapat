import React, { useEffect, useRef, useState } from 'react';
import DeviceConnectionStatus from './DeviceConnectionStatus.jsx';
import Button from './Button.jsx';
import Dialog from './Dialog.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { connectionProgress, deviceOperationError } from './deviceConnection.js';
import { createAddedDeviceReader } from './onboardingReaders.js';
import { useSubmit } from './useSubmit.js';
import RemoteBackendInstall from './RemoteBackendInstall.jsx';

export default function AddDeviceDialog({ source, devices, deviceClient, onSelect, onOpenCopy, onClose }) {
  const [target, setTarget] = useState(''), [name, setName] = useState(''), [id, setId] = useState(null);
  const [counts, setCounts] = useState(null), [readError, setReadError] = useState('');
  const promptedCopyRef = useRef(false);
  const { pending: saving, error, run } = useSubmit({ errorText: deviceOperationError });
  const device = devices.find(value => value.id === id);
  useEffect(() => {
    if (device?.state !== 'ready' || !id || promptedCopyRef.current || !onOpenCopy) return;
    promptedCopyRef.current = true;
    onOpenCopy({ trigger: 'joined', targetDeviceId: id, peerName: device.name });
  }, [device, id, onOpenCopy]);
  useEffect(() => {
    setCounts(null); setReadError('');
    if (device?.state !== 'ready') return;
    const reader = createAddedDeviceReader(deviceClient(id), id);
    reader.subscribe(({ data, error }) => {
      setCounts(data);
      setReadError(error ? error.message || '未能读到工位和窗口。' : '');
    });
    void reader.read(); return reader.dispose;
  }, [device, id, deviceClient]);
  const submit = event => {
    event.preventDefault();
    if (id || !target.trim()) return;
    return run(() => source.add({ sshTarget: target.trim(), name: name.trim() || target.trim() }), { onSuccess: value => setId(value.id) });
  };
  return <Dialog className="device-dialog" title="连一台设备" titleId="add-device-title" onCloseRequest={() => { if (!device?.install?.progress) onClose(); }} onSubmit={submit} actions={device?.install?.progress ? null : id && device?.install ? <Button onClick={onClose}>关闭</Button> : <><Button onClick={onClose}>取消</Button><Button variant="primary" type="submit" disabled={saving || !!id || !target.trim()}>{saving ? '正在添加…' : '完成'}</Button></>}>
      <label>地址<input aria-label="设备地址" value={target} disabled={saving || !!id} autoFocus onChange={event => setTarget(event.target.value)} placeholder="平时敲在 ssh 后面的那个词" /></label>
      <label>叫它什么<input aria-label="设备名字" value={name} disabled={saving || !!id} onChange={event => setName(event.target.value)} placeholder="不填就用地址" /></label>
      {error && <ErrorState>{error}</ErrorState>}
      {id && <section className="device-connect-progress" aria-label="连接进度" aria-live="polite">
        <ol>{connectionProgress(device).map(step => <li key={step.text} data-state={step.state}><span aria-label={{ done: '完成', failed: '失败', current: '进行中', waiting: '等待' }[step.state]}>{step.state === 'done' ? '✓' : step.state === 'failed' ? '×' : '·'}</span>{step.text}</li>)}</ol>
        {!device?.install?.progress && <DeviceConnectionStatus device={device} onRetry={source.retry} expanded retryLabel="再试一次" />}
        <RemoteBackendInstall device={device} client={deviceClient?.(id)} bridge={deviceClient?.(id)?.bridge} onOpenTerminal={command => { onClose(); onSelect(id, { name: 'device-terminal', terminalInput: command }); }} onOpenSettings={() => { onClose(); onSelect(id, 'settings'); }} />
        {counts && <p className="device-read-counts">读到 {counts.workspaces} 个工位、{counts.windows} 个窗口</p>}
        {readError && <ErrorState>{readError}</ErrorState>}
      </section>}
  </Dialog>;
}
