import React, { useEffect, useState } from 'react';
import { loginCopy } from './login-text.js';
import { keyRows } from './device-keys.js';
import Button from './Button.jsx';
import { LoadingState } from './StatusMessage.jsx';
import DeviceMagpie from './DeviceMagpie.jsx';
import { createDeviceKeysRead } from './deviceKeysRead.js';

export default function DeviceKeys({ client, magpieVisible, onOpenLink, agents, connected, capabilities, health, revision = 0, actionOpen, onSwap, onEdit, onDelete }) {
  const capable = (capabilities || []).includes('login-key-only');
  const manageable = (capabilities || []).includes('login-custom-providers');
  const [loaded, setLoaded] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!connected || !capable) return;
    const store = createDeviceKeysRead(client, manageable);
    const unsubscribe = store.subscribe(next => { if (next) setLoaded(next); });
    void store.read();
    return () => { unsubscribe(); store.dispose(); };
  }, [client, connected, capable, manageable, attempt, revision]);
  const result = loaded?.client === client ? loaded.data : null;
  const rows = result && result !== 'error' ? keyRows(result.providers, agents, { manage: manageable, models: result.models }) : [];
  const piMissing = result && result !== 'error' && result.pi?.available === false;
  return <section className="device-section device-keys" aria-labelledby={`${client.deviceId}-keys-heading`}>
    <h2 id={`${client.deviceId}-keys-heading`}>{loginCopy.keysTitle}</h2>
    {!connected ? <p className="device-note">连上以后这里接着显示</p>
      : !health ? <LoadingState>正在读后台状态…</LoadingState>
      : !capable ? <p className="device-note">{loginCopy.keysOldBackend}</p>
      : result === 'error' ? <p className="device-note">{loginCopy.keysReadFailed} <Button variant="link" className="device-link" onClick={() => setAttempt(value => value + 1)}>{loginCopy.keysReread}</Button></p>
      : result === null ? <p className="device-note">{loginCopy.reading}</p>
      : <>
        <ul className="device-keys-list">
          {rows.map(row => <li key={row.id} className="device-keys-row">
            <span className="device-keys-name">{row.name}{row.endpointText && <small>{row.endpointText}</small>}</span>
            {row.modelText && <span className="device-keys-model">{row.modelText}</span>}
            <span className="device-keys-credential">{row.credentialText}</span>
            <span className="device-keys-windows">{row.windows > 0 ? loginCopy.keyWindows(row.windows) : loginCopy.keyNoWindows}</span>
            <span className="device-keys-actions">
              {row.magpie && magpieVisible && <DeviceMagpie bridge={client.bridge} visible={magpieVisible} onOpenLink={onOpenLink} />}
              {row.canSwap && <Button size="compact" disabled={actionOpen} onClick={() => onSwap(row)}>{loginCopy.swapKey}</Button>}
              {row.canEdit && <Button size="compact" disabled={actionOpen} onClick={() => onEdit(row)}>{loginCopy.editProvider}</Button>}
              {row.canDelete && <Button size="compact" disabled={actionOpen} onClick={() => onDelete(row)}>{loginCopy.deleteProvider}</Button>}
            </span>
          </li>)}
        </ul>
        {piMissing && <p className="device-note">{loginCopy.onlyClaude}</p>}
        <p className="device-note device-keys-footnote">{manageable ? loginCopy.keysManagedFootnote : loginCopy.keysFootnote}</p>
      </>}
  </section>;
}
