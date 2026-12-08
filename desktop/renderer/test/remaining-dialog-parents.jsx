import React, { useState } from 'react';
import ResidentServices from '@source/ResidentServices.jsx';
import PhonePage from '@source/PhonePage.jsx';
import DevicePage from '@source/DevicePage.jsx';
import DeviceSidebarSection from '@source/DeviceSidebarSection.jsx';
import ConnectionMenu from '@source/ConnectionMenu.jsx';
import AddDeviceDialog from '@source/AddDeviceDialog.jsx';

export default function RemainingDialogParents({ kind, state }) {
  const [added, setAdded] = useState(false), [visible, setVisible] = useState(true);
  const [fixture] = useState(() => {
    const device = { id: 'parent-remote', name: '样张远端', kind: 'ssh', sshTarget: 'fixture-ssh', state: 'offline', reason: 'needs_key', enabled: true };
    const retry = id => { state.calls.push({ action: 'retry', id }); return new Promise((resolve, reject) => { state.resolve = resolve; state.reject = () => reject(Error('合成的重连失败')); }); };
    const source = { retry, add: async value => { state.calls.push({ action: 'add', value }); setAdded(true); return { id: device.id }; } };
    const client = {
      deviceId: device.id, device: () => device, revision: () => 1, subscribe: () => () => {},
      bridge: { getPhoneServeStatus: async () => ({ state: 'off', url: 'https://sample.example.test/m/' }) },
      api: async route => {
        state.calls.push({ action: 'read', route });
        if (route === '/api/services') return { checkedAt: '2026-10-26T16:00:00Z', registry: { ok: true }, services: [{ id: 'sample-service', name: '示例服务', logs: 0, launchd: { state: 'running', pid: 10, runs: 1 }, health: { state: 'ok', status: 200, ms: 1 } }] };
        if (route === '/api/phone/phones') return { phones: [{ id: 'sample-phone', name: '示例手机', createdAt: '2026-10-26T16:00:00Z', connected: true, pushEnabled: false }] };
        throw Error('Unexpected parent fixture API: ' + route);
      },
    };
    const phoneDevice = { id: 'local', name: '样张本机', kind: 'local', state: 'ready' };
    const phoneClient = { ...client, deviceId: phoneDevice.id, device: () => phoneDevice };
    return { device, source, client, phoneClient };
  });
  const { device, source, client, phoneClient } = fixture;
  if (!visible) return null;
  if (kind === 'service-parent') return <ResidentServices client={client} connected />;
  if (kind === 'phone-enable-parent' || kind === 'phone-revoke-parent') return <PhonePage client={phoneClient} />;
  if (kind === 'retry-sidebar') return <DeviceSidebarSection device={device} source={source} collapsed={false} onToggle={() => {}} onSelect={() => {}} />;
  if (kind === 'retry-menu') return <ConnectionMenu devices={[device]} source={source} deviceClient={() => client} onSelect={() => {}} />;
  if (kind === 'retry-device') return <DevicePage client={client} agents={{}} workspaces={[]} active onRetryDevice={source.retry} />;
  if (kind === 'retry-add') return <AddDeviceDialog source={source} devices={added ? [device] : []} deviceClient={() => client} onClose={() => setVisible(false)} />;
  throw Error('Unknown parent fixture: ' + kind);
}
