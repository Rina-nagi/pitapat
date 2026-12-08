import React, { useState } from 'react';
import Button from './Button.jsx';
import IconButton from './IconButton.jsx';
import Icon from './Icon.jsx';
import Field from './Field.jsx';
import GroupCard from './GroupCard.jsx';
import ContextMenu, { contextMenuRequest } from './ContextMenu.jsx';
import DeviceConnectionStatus from './DeviceConnectionStatus.jsx';
import { Grid, Row } from './Layouts.jsx';
import { EmptyState, ErrorState } from './StatusMessage.jsx';
import { deviceOperationError, deviceTone } from './deviceConnection.js';
import './connection-menu.css';
import { holdComposingEnter } from './imeComposition.js';
import { useSubmitEach } from './useSubmit.js';

const deviceTarget = device => device.kind === 'local' ? '本机 · 一直在' : `${device.kind === 'link' ? '关联码' : `SSH · ${device.sshTarget}`} ·`;

export default function ConnectionDevices({ devices, source, linked, onSelect, onLeave, onCancelMember }) {
  const [editing, setEditing] = useState(null), [name, setName] = useState(''), [removing, setRemoving] = useState(null), [error, setError] = useState(''), [menu, setMenu] = useState(null);
  const { isPending, run } = useSubmitEach();
  const act = (id, operation) => run(id, () => { setError(''); return operation(); }, {
    onSuccess: () => { setEditing(null); setRemoving(null); },
    onError: value => setError(deviceOperationError(value)),
  });
  const rename = device => { setEditing(device.id); setName(device.name); setRemoving(null); setError(''); };
  const remove = device => { setRemoving(device.id); setEditing(null); };
  const actions = device => {
    if (device.revoked) return [{ label: '删掉这条记录…', onSelect: () => remove(device) }];
    const renameItem = { label: '改名', onSelect: () => rename(device) };
    if (device.kind === 'local') return [renameItem];
    if (device.kind === 'link') return [renameItem, device.role === 'main' ? { label: '退出连接…', onSelect: onLeave } : { label: '取消关联这台…', onSelect: () => onCancelMember(device) }];
    return [renameItem, { label: device.enabled === false ? '连上' : '断开', onSelect: () => act(device.id, () => source.setEnabled(device.id, device.enabled === false)) }, { label: '从清单删掉…', onSelect: () => remove(device) }];
  };
  const isMain = device => device.kind === 'link' && device.role === 'main' || device.kind === 'local' && !linked;
  const groups = [['主设备', devices.filter(isMain)], ['已关联设备', devices.filter(device => !isMain(device))]];
  const menuDevice = devices.find(device => device.id === menu?.id);
  return <><Grid className="connection-devices">{groups.map(([title, values]) => <section key={title} aria-label={title}><h3 className="connection-group-title">{title}</h3>{values.length ? <GroupCard>{values.map(device => {
    const busy = isPending(device.id), open = () => { if (!device.revoked) onSelect(device.id, 'overview'); };
    return <div key={device.id} className="connection-device" data-connection-device={device.id} data-revoked={device.revoked || undefined} onClick={event => { if (!event.target.closest('button, form, [role="menu"]')) open(); }}>
      <i className="status-dot connection-dot" data-tone={deviceTone(device)} aria-hidden="true" />
      <Button variant="row" className="connection-device-name" aria-label={`打开${device.name}的设备页`} disabled={device.revoked} onClick={open}>{device.name}</Button>
      <IconButton className="connection-device-more" aria-label={`${device.name}的更多操作`} aria-haspopup="menu" aria-expanded={menu?.id === device.id} disabled={busy} onClick={event => setMenu({ id: device.id, request: contextMenuRequest(event) })}><Icon name="dots" size={16} /></IconButton>
      {!device.revoked && <Icon name="next" size={13} className="connection-device-caret" />}
      <div className="connection-target"><span>{deviceTarget(device)}</span>{device.kind !== 'local' && <DeviceConnectionStatus device={device} onRetry={source.retry} showExtra />}</div>
      {device.install?.offer === 'install' && <p className="device-note">到这台的设备页点「替我装上」。</p>}
      {editing === device.id && <form className="connection-rename" onSubmit={event => { event.preventDefault(); if (name.trim()) return act(device.id, () => source.rename(device.id, name.trim())); }}><Row gap={2}><Field aria-label="新的设备名字" value={name} disabled={busy} autoFocus onKeyDown={holdComposingEnter} onChange={event => setName(event.target.value)} /><Button type="submit" size="compact" disabled={!name.trim() || busy}>保存</Button><Button variant="ghost" size="compact" disabled={busy} onClick={() => { setEditing(null); setError(''); }}>取消</Button></Row></form>}
      {removing === device.id && <div className="connection-delete"><ErrorState>{device.revoked ? '只删这条已取消关联的旧记录，不动其他设备。' : '从清单里拿掉，不动那台设备上的任何东西'}</ErrorState><Row gap={2}><Button variant="danger" size="compact" disabled={busy} onClick={() => act(device.id, () => source.remove(device.id))}>确认删掉</Button><Button variant="ghost" size="compact" disabled={busy} onClick={() => setRemoving(null)}>取消</Button></Row></div>}
    </div>;
  })}</GroupCard> : <EmptyState>还没有{title}</EmptyState>}</section>)}</Grid>
    {menuDevice && <ContextMenu request={menu.request} label={`${menuDevice.name}的操作`} onClose={() => setMenu(null)} items={actions(menuDevice)} />}
    {error && <ErrorState>{error}</ErrorState>}</>;
}
