import React from 'react';
import Icon from './Icon.jsx';
import IconButton from './IconButton.jsx';
import Button from './Button.jsx';
import DeviceConnectionStatus from './DeviceConnectionStatus.jsx';
import './device-sidebar.css';

export default function DeviceSidebarSection({ device, source, collapsed, onToggle, onSelect, children }) {
  const disconnected = !['ready', 'connecting'].includes(device.state);
  return <section className="sidebar-device" data-sidebar-device={device.id} data-kind={device.kind} data-disconnected={disconnected || undefined}>
    {device.kind !== 'local' && <div className="sidebar-device-heading">
      <IconButton className="sidebar-device-toggle" aria-label={`${collapsed ? '展开' : '收起'}${device.name}`} aria-expanded={!collapsed} onClick={onToggle}><Icon name="chevron" size={15} className={collapsed ? 'folded' : ''} /></IconButton>
      <Button variant="menu" type="button" className="sidebar-device-name" onClick={() => onSelect(device.id)}><span>{device.name}</span><Icon name="next" size={13} className="sidebar-device-caret" /></Button>
    </div>}
    {(device.state !== 'ready' || device.missing?.length > 0) && <DeviceConnectionStatus device={device} showStartingSeconds onRetry={source?.retry} onEnable={source?.setEnabled ? id => source.setEnabled(id, true) : undefined} />}
    {device.install?.offer === 'install' && <p className="device-note">到设备页点「替我装上」。</p>}
    <div className="sidebar-device-content" hidden={device.kind !== 'local' && collapsed}>{device.kind === 'link' && device.state !== 'ready' && <p className="device-note">上次看到</p>}{children}</div>
  </section>;
}
