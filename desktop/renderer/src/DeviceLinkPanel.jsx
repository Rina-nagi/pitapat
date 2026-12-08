import React, { useEffect, useState } from 'react';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import Icon from './Icon.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import AddDeviceDialog from './AddDeviceDialog.jsx';
import DeviceLinkCodeDialog from './DeviceLinkCodeDialog.jsx';
import DeviceLinkForm from './DeviceLinkForm.jsx';
import './device-link.css';
import { createDeviceLinkRead } from './deviceLinkRead.js';

function Choice({ title, children, disabled, onClick }) {
  return <Button variant="card" className="device-add-choice" disabled={disabled} onClick={onClick}><strong>{title}</strong><span>{children}</span><Icon name="next" size={13} /></Button>;
}

export default function DeviceLinkPanel({ bridge, devices, source, deviceClient, onSelect, onLeave, onOpenCopy, onClose }) {
  const [screen, setScreen] = useState({ kind: 'choose' }), [{ status, error }, setRead] = useState({ status: null, error: '' }), [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!bridge?.getDeviceLink) return;
    const store = createDeviceLinkRead(bridge);
    const unsubscribe = store.subscribe(setRead);
    void store.read();
    return () => { unsubscribe(); store.dispose(); };
  }, [bridge, revision]);
  const main = devices.find(device => device.kind === 'link' && device.role === 'main');
  const linked = !!main || !!(status && !status.operation && status.address !== null);
  const member = devices.some(device => device.kind === 'link' && device.role === 'member' && !device.revoked);
  const back = () => { setScreen({ kind: 'choose' }); setRevision(value => value + 1); };
  const openCopy = onOpenCopy ? request => { onClose(); onOpenCopy(request); } : undefined;
  if (screen.kind === 'ssh') return <AddDeviceDialog source={source} devices={devices} deviceClient={deviceClient} onSelect={onSelect} onOpenCopy={openCopy} onClose={onClose} />;
  if (screen.kind === 'code') return <DeviceLinkCodeDialog bridge={bridge} onClose={back} />;
  if (screen.kind === 'join') return <DeviceLinkForm bridge={bridge} devices={devices} initialStatus={status} source={source} deviceClient={deviceClient} onOpenMain={(id, windowId) => { onClose(); onSelect(id, { name: 'conversation', windowId }); }} onOpenCopy={onOpenCopy} onClose={back} />;
  return <Dialog title="添加设备" titleId="device-add-title" className="device-link-dialog device-add-dialog" closeLabel="关闭添加设备" onCloseRequest={onClose}>
    <p className="device-link-note">选一种连法，点哪个进哪个。</p>
    <Choice title="用 SSH 连一台服务器" onClick={() => setScreen({ kind: 'ssh' })}>填地址，这台电脑通过 SSH 连过去；那台还没装后台的话可以替你装上。</Choice>
    {bridge?.getDeviceLink && <>
      {main?.reason === 'revoked' ? <p className="device-link-note">主设备已取消这台的关联。要重新关联，先在设备菜单这台的「⋯」里退出连接。</p>
        : linked && !main ? <div className="device-link-actions"><p>这台留着一份没走完的关联设置，清单里还没有主设备。</p><Button onClick={() => setScreen({ kind: 'join' })}>查看连接状态</Button><Button onClick={onLeave}>退出连接</Button></div>
        : linked ? <div className="device-link-actions"><p>已关联到主设备「{main.name}」。退出连接在设备菜单这台的「⋯」里。</p>{status && main.state !== 'ready' && <Button onClick={() => setScreen({ kind: 'join' })}>查看连接状态</Button>}</div>
        : status && !status.operation ? <>
          <Choice title="让另一台电脑关联到这台" onClick={() => setScreen({ kind: 'code' })}>这台当主设备，出一个关联码，拿到另一台上输入。</Choice>
          <Choice title="把这台关联到主设备" disabled={member} onClick={() => setScreen({ kind: 'join' })}>输入主设备给的关联码，这台跟着主设备的群、看板和窗口。</Choice>
        </>
        : !error && (status?.operation ? <p role="status">关联操作正在进行，请稍后重新读取。</p> : <LoadingState>正在读取关联状态…</LoadingState>)}
      {(error || status?.operation) && <>{error && <ErrorState>{error}</ErrorState>}<Button onClick={() => setRevision(value => value + 1)}>重新读取关联状态</Button></>}
    </>}
  </Dialog>;
}
