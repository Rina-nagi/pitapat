import React, { useEffect, useState } from 'react';
import { providerNames } from './LoginFlow.js';
import Button from './Button.jsx';
import { loginCopy, deviceProviderText, cannotLoginText } from './login-text.js';
import { canLogin, loginAccess, loginReady } from './loginTransport.js';

export default function LoginDevices({ devices, deviceClient, selected, onChoose }) {
  const [rows, setRows] = useState({});
  useEffect(() => {
    let current = true;
    const controllers = [];
    setRows({});
    for (const device of devices) {
      if (!loginReady(device)) continue;
      const client = deviceClient(device.id), revision = client.revision(), controller = new AbortController();
      controllers.push(controller);
      client.api('/api/login/providers', { cache: 'no-store', signal: controller.signal }).then(value => {
        if (current && revision === client.revision()) setRows(rows => ({ ...rows, [device.id]: value }));
      }).catch(() => { if (current && revision === client.revision()) setRows(rows => ({ ...rows, [device.id]: { error: loginCopy.providersFailed } })); });
    }
    return () => { current = false; controllers.forEach(controller => controller.abort()); };
  }, [devices, deviceClient]);
  return <><p className="login-description">{loginCopy.devicePrivacy}</p><div className="login-options login-scroll-options">{devices.map(device => {
    const row = rows[device.id];
    return <Button variant="card" key={device.id} className="login-option" disabled={!loginReady(device)} aria-pressed={selected === device.id} onClick={() => onChoose(device.id)}>
      <span>{device.name}<small>{!canLogin(device) ? cannotLoginText(loginAccess(device)) : !loginReady(device) ? loginCopy.deviceOffline : !row ? loginCopy.reading : row.error || row.providers.filter(item => item.loggedIn).map(item => providerNames[item.id] || item.name).join('、') || loginCopy.loginToConnect}</small>
        {row?.providers?.filter(item => item.authSource === 'environment').map(item => <small key={item.id}>{deviceProviderText({ ...item, name: providerNames[item.id] || item.name })}</small>)}
        {row?.pi?.available === false && <small>{loginCopy.onlyClaude}</small>}
      </span>
    </Button>;
  })}</div></>;
}
