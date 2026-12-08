import React, { useEffect, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import { createScopedRendererRead } from './scopedRendererRead.js';
import { backendInterruptionEntries } from './backendInterruption.js';

export default function UpgradeBackendDialog({ device, client, onConfirm, onClose }) {
  const cancel = useRef(null), [read, setRead] = useState({ agents: null, error: null });
  useEffect(() => {
    const reader = createScopedRendererRead(client, device.id, (step, signal) => step(() => client.api('/api/agents/status', { signal })));
    reader.subscribe(({ data, error }) => setRead({ agents: data, error: error ? '读不到那台正在干活的小机。请关掉这个确认框，再试一次。' : null }));
    void reader.read();
    return reader.dispose;
  }, [client, device.id]);
  const roster = read.agents;
  const busy = backendInterruptionEntries(roster || {});
  return <Dialog className="remote-install-confirm" title={<>升级 {device.name} 的后台到 {device.install.appVersion}？</>} titleId="backend-upgrade-title" initialFocusRef={cancel} onCloseRequest={onClose} actions={<><Button ref={cancel} autoFocus onClick={onClose}>取消</Button><Button variant="primary" disabled={!roster} onClick={onConfirm}>升级到 {device.install.appVersion}</Button></>}>
    <p>升级要重启那台的后台，会打断正在干活的小机。</p>
    {read.error && <ErrorState>{read.error}</ErrorState>}
    {!roster && !read.error && <LoadingState>正在读那台正在干活的小机…</LoadingState>}
    {roster && (busy.length ? <ul aria-label="正在干活的小机">{busy.map(([id, agent]) => <li key={id}>{agent.displayName || id}</li>)}</ul> : <EmptyState>现在没有正在干活的小机。</EmptyState>)}
    <p>新版起不来会换回上一版。刚才被打断的那一轮不会自动重跑。</p>
  </Dialog>;
}
