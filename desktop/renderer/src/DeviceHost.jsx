import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { deviceSource } from './deviceSource.js';
import { createDeviceClient } from './deviceClient.js';
import { createChatSearch } from './chatSearchReader.js';
import { createWindowDirectory } from './windowDirectory.js';
import useDeviceSwitchFocus from './useDeviceSwitchFocus.js';

export default function DeviceHost({ Component, activeDeviceId }) {
  const [devices, setDevices] = useState(() => deviceSource.devices());
  const [selection, setSelection] = useState(null), [navigation, setNavigation] = useState({ id: null, serial: 0 });
  const [loginRequest, setLoginRequest] = useState({ id: null, serial: 0 });
  const [loginNotice, setLoginNotice] = useState({ id: null, serial: 0 });
  const clients = useRef(new Map()), previousDevices = useRef(devices), sidebarTargets = useRef(new Map());
  const [sidebarTab, setSidebarTab] = useState('workspace');
  for (const device of devices) if (devices.length > 1 && !sidebarTargets.current.has(device.id)) sidebarTargets.current.set(device.id, document.createElement('div'));
  const deviceClient = useCallback(id => clients.current.get(id), []);
  const [chatSearch] = useState(() => createChatSearch({ devices: () => deviceSource.devices(), clientOf: deviceClient }));
  const [windowDirectory] = useState(createWindowDirectory);
  for (const device of devices) if (!clients.current.has(device.id)) clients.current.set(device.id, createDeviceClient(deviceSource, device.id));
  useEffect(() => {
    const refresh = () => setDevices([...deviceSource.devices()]);
    const unsubscribe = deviceSource.subscribe(refresh);
    refresh();
    return () => { unsubscribe(); chatSearch.dispose(); clients.current.forEach(client => client.dispose()); clients.current.clear(); };
  }, []);
  useEffect(() => {
    const retained = new Set(devices.map(device => device.id));
    for (const [id, client] of clients.current) if (!retained.has(id)) { client.dispose(); clients.current.delete(id); sidebarTargets.current.delete(id); windowDirectory.forget(id); }
    chatSearch.devicesChanged();
    setNavigation(value => value.id && !retained.has(value.id) ? { ...value, id: null, section: undefined } : value);
  }, [devices]);
  const requested = activeDeviceId ?? selection;
  const requestedDevice = devices.find(device => device.id === requested);
  const justDisabled = requestedDevice?.enabled === false && previousDevices.current.find(device => device.id === requested)?.enabled !== false;
  const selected = (justDisabled ? undefined : requestedDevice?.id) ?? devices.find(device => device.kind === 'local')?.id ?? devices[0]?.id;
  useEffect(() => { previousDevices.current = devices; if (requested !== selected) setSelection(selected); }, [devices, requested, selected]);
  const deskRef = useDeviceSwitchFocus(selected);
  const selectDevice = (id, section) => {
    const remaining = deviceSource.devices(), target = remaining.find(device => device.id === id);
    setSelection(target?.id ?? remaining.find(device => device.kind === 'local')?.id ?? remaining[0]?.id);
    setNavigation(value => ({ id: target?.id, section: target ? section : undefined, serial: value.serial + 1 }));
  };
  const localId = devices.find(device => device.kind === 'local')?.id;
  useEffect(() => localId && deviceSource.localBridge(localId).onOpenVoiceSettings(({ deviceId, section }) => selectDevice(deviceId, { name: 'settings', voice: section })), [localId]);
  const requestLogin = id => {
    const device = deviceSource.devices().find(device => device.id === id);
    if (!device || device.state !== 'ready' || device.enabled === false || !device.capabilities?.includes('login')) return false;
    setSelection(id);
    setLoginRequest(value => ({ id, serial: value.serial + 1 }));
    return true;
  };
  const consumeLogin = (id, serial) => setLoginRequest(value => value.id === id && value.serial === serial ? { ...value, id: null } : value);
  const removedLogin = text => {
    const remaining = deviceSource.devices(), id = remaining.find(device => device.kind === 'local')?.id ?? remaining[0]?.id;
    setSelection(id);
    setLoginNotice(value => ({ id, text, serial: value.serial + 1 }));
  };
  if (!devices.length) {
    const error = deviceSource.error?.();
    return error ? <ErrorState>{error}</ErrorState> : <LoadingState>正在读取设备清单…</LoadingState>;
  }
  return devices.map(device => <Component key={device.id} client={clients.current.get(device.id)} active={selected === device.id} deskRef={deskRef(device.id)} devices={devices} deviceSource={deviceSource} deviceClient={deviceClient} chatSearch={chatSearch} windowDirectory={windowDirectory} onSelectDevice={selectDevice} onRequestLogin={requestLogin} onLoginConsumed={consumeLogin} loginRequest={loginRequest.id === device.id ? loginRequest.serial : 0} loginNotice={loginNotice.id === device.id ? loginNotice : null} onLoginRemoved={removedLogin} deviceNavigation={navigation.id === device.id ? navigation : null} onActivateDevice={setSelection} sidebarTargets={devices.length > 1 ? sidebarTargets.current : undefined} sidebarTab={sidebarTab} onSidebarTab={setSidebarTab} />);
}
