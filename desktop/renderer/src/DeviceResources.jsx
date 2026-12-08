import React, { useEffect, useState } from 'react';
import { createDeviceResourcesRead } from './deviceResourcesRead.js';
import DevicePrerequisites from './DevicePrerequisites.jsx';
import { LoadingState } from './StatusMessage.jsx';
import { createDevicePrerequisitesRead } from './devicePrerequisitesRead.js';

function gigabytes(bytes) {
  const value = bytes / 1024 ** 3;
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} GB`;
}

export default function DeviceResources({ client, connected, revision, supported, prerequisitesSupported }) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    setResult(null);
    if (!connected || !supported) return;
    const store = createDeviceResourcesRead(client, revision);
    const unsubscribe = store.subscribe(setResult);
    let timer;
    const visibility = () => {
      clearInterval(timer);
      const visible = document.visibilityState !== 'hidden';
      store.select(visible);
      if (!visible) return;
      void store.read();
      timer = setInterval(store.read, 60000);
    };
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => { clearInterval(timer); unsubscribe(); store.dispose(); document.removeEventListener('visibilitychange', visibility); };
  }, [client, connected, revision, supported]);

  const [prerequisites, setPrerequisites] = useState(null);
  useEffect(() => {
    setPrerequisites(null);
    if (!connected || !supported || !prerequisitesSupported) return;
    const store = createDevicePrerequisitesRead(client);
    const unsubscribe = store.subscribe(setPrerequisites);
    store.select(true);
    void store.read();
    return () => { unsubscribe(); store.dispose(); };
  }, [client, connected, supported, prerequisitesSupported]);

  if (!supported) return null;
  const current = connected && result?.client === client && result.revision === revision ? result.data : null;
  return <section className="device-section device-resources" aria-labelledby={`${client.deviceId}-resources-heading`}>
    <h2 id={`${client.deviceId}-resources-heading`}>这台设备</h2>
    {!connected ? <p className="device-note">连上以后这里接着显示</p> : !current ? <LoadingState>正在读设备状态…</LoadingState> : <dl className="device-resource-list">
      <div><dt>磁盘</dt><dd>{current.disk ? <>还剩 {gigabytes(current.disk.freeBytes)}（共 {gigabytes(current.disk.totalBytes)}）{current.disk.low && <span className="device-resource-warning">快满了</span>}</> : '读不到'}</dd></div>
      <div><dt>内存</dt><dd>{current.memory ? <>还能用 {gigabytes(current.memory.availableBytes)}（共 {gigabytes(current.memory.totalBytes)}）{current.memory.low && <span className="device-resource-warning">不够了</span>}</> : '读不到'}</dd></div>
    </dl>}
    <DevicePrerequisites data={prerequisites} className="device-note device-resource-warning" />
  </section>;
}
