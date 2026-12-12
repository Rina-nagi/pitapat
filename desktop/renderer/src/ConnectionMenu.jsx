import React, { useEffect, useRef, useState } from 'react';
import Button from './Button.jsx';
import Icon from './Icon.jsx';
import ConnectionDevices from './ConnectionDevices.jsx';
import DeviceLinkPanel from './DeviceLinkPanel.jsx';
import DeviceLinkLeaveDialog from './DeviceLinkLeaveDialog.jsx';
import CancelMemberDialog from './CancelMemberDialog.jsx';
import { connectionHealth, connectionSummary } from './deviceConnection.js';
import useOverlayDismiss, { restoreOverlayFocus } from './useOverlayDismiss.js';
import Tooltip from './Tooltip.jsx';
import './connection-menu.css';

function moveRowFocus(event) {
  if (!['ArrowDown', 'ArrowUp'].includes(event.key) || event.target.closest('[role=menu], form')) return;
  const rows = [...event.currentTarget.querySelectorAll('.connection-device-name:not(:disabled), .connection-add')];
  const index = rows.indexOf(event.target);
  event.preventDefault();
  rows[index < 0 ? 0 : (index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
}

export default function ConnectionMenu({ devices, source, deviceClient, onSelect, onOpenCopy, active = true }) {
  const surface = useRef(null), trigger = useRef(null);
  const [open, setOpen] = useState(false), [dialog, setDialog] = useState(null), [notice, setNotice] = useState('');
  const bridge = source.localBridge?.('local');
  const listed = devices.filter(device => !device.revoked), health = connectionHealth(listed);
  const main = devices.find(device => device.kind === 'link' && device.role === 'main');
  const close = () => { setOpen(false); setNotice(''); };
  useEffect(() => { if (!active) { close(); setDialog(null); } }, [active]);
  useEffect(() => { if (open) surface.current?.querySelector('.connection-device-name:not(:disabled), .connection-add')?.focus({ preventScroll: true }); }, [open]);
  useOverlayDismiss({ open: open && active, surface, trigger, onClose: close });
  const closeToTrigger = () => { restoreOverlayFocus(trigger.current); close(); };
  const select = (id, section) => { closeToTrigger(); onSelect(id, section); };
  const show = next => { closeToTrigger(); setDialog(next); };
  const finish = message => { setDialog(null); setNotice(message); setOpen(true); };
  return <div className="connection-menu">
    <Button ref={trigger} variant="row" className="connection-trigger" aria-label="连接菜单" aria-haspopup="true" aria-expanded={open} onClick={() => open ? close() : setOpen(true)}>
      <Icon name="devices" size={17} /><span>{connectionSummary(listed)}</span><Tooltip><i className="status-dot connection-dot" data-tone={health.tone} role="img" aria-label={health.text} /></Tooltip><Icon name="chevron" size={13} className="connection-caret" />
    </Button>
    {open && <section ref={surface} className="connection-popover" aria-label="设备连接" onKeyDown={moveRowFocus}>
      {notice && <p role="status" className="connection-notice">{notice}</p>}
      <ConnectionDevices devices={devices} source={source} linked={!!main} onSelect={select} onLeave={() => show({ kind: 'leave' })} onCancelMember={device => show({ kind: 'cancel', device })} />
      <Button variant="row" className="connection-add" onClick={() => show({ kind: 'add' })}>＋ 添加设备…</Button>
    </section>}
    {active && dialog?.kind === 'add' && <DeviceLinkPanel bridge={bridge} devices={devices} source={source} deviceClient={deviceClient} onSelect={onSelect} onLeave={() => setDialog({ kind: 'leave' })} onOpenCopy={onOpenCopy} onClose={() => setDialog(null)} />}
    {active && dialog?.kind === 'leave' && <DeviceLinkLeaveDialog bridge={bridge} mainName={main?.name} onClose={() => setDialog(null)} onDone={value => finish(value.message)} />}
    {active && dialog?.kind === 'cancel' && <CancelMemberDialog bridge={bridge} device={dialog.device} onClose={() => setDialog(null)} onDone={() => finish('已取消这台的关联，旧记录保留在清单里。')} />}
  </div>;
}
