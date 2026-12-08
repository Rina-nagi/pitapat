import React from 'react';
import Field from '../src/Field.jsx';

export default function MobileDevicePicker({ devices, value, onChange }) {
  return <div className="mobile-device-picker"><Field as="select" aria-label="选择设备" value={value} onChange={event => onChange(event.target.value)}>{devices.map(device => <option key={device.id} value={device.id}>{device.name}</option>)}</Field></div>;
}
