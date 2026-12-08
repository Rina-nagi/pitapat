import React from 'react';
import Button from './Button.jsx';
import { EmptyState, ErrorState } from './StatusMessage.jsx';
import deviceAccess from './linkedDeviceAccess.mjs';
import { deviceStateText } from './deviceConnection.js';

export function canChoosePhoneDevice(device) {
  return !!device && deviceAccess[device.kind]?.phones.allowed !== false && device.state === 'ready' && device.enabled !== false;
}

export default function PhonePairingDevices({ devices, onChoose, error }) {
  const available = devices.filter(canChoosePhoneDevice);
  return <section className="phone-page" aria-labelledby="phone-pairing-heading">
    <section className="phone-section">
      <h2 id="phone-pairing-heading">手机配对</h2>
      <p>先选一台要让手机连接的设备。</p>
      {error && <ErrorState>{error}</ErrorState>}
      {available.length ? <ul className="phone-device-list">{available.map(device => <li key={device.id}>
        <Button onClick={() => onChoose(device.id)}>{device.name}<span className="phone-secondary">{deviceStateText(device)}</span></Button>
      </li>)}</ul> : <EmptyState>暂时没有可连接的设备。设备连上后会出现在这里。</EmptyState>}
    </section>
  </section>;
}
