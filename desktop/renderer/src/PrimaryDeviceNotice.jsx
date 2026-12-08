import React, { useEffect, useState } from 'react';
import Button from './Button.jsx';
import { createMainAgentSettingsReader, emptyMainAgent } from './globalSettingsReads.js';

export default function PrimaryDeviceNotice({ localClient, devices, hub, loginItem, onLink }) {
  const [{ mainAgent }, setMain] = useState(emptyMainAgent);
  const local = devices?.find(device => device.kind === 'local');
  const connected = local?.state === 'ready';
  useEffect(() => {
    if (!localClient) return;
    const main = createMainAgentSettingsReader(localClient.api, connected, emptyMainAgent);
    setMain(emptyMainAgent);
    main.subscribe(setMain); main.read();
    return main.dispose;
  }, [localClient, connected]);
  const linked = devices?.some(device => device.kind === 'link' && device.role === 'main');
  const primary = (local && hub?.homeDeviceId === local.id) || devices?.some(device => device.kind === 'link' && device.role === 'member' && !device.revoked);
  return <>
    {primary && <><p>这台是主设备。{mainAgent?.workspace && mainAgent?.window && !mainAgent.problem ? '主 agent 住这里。' : ''}</p>
      {loginItem?.enabled === false && <p className="settings-note">建议打开『开机自己打开』，并让电脑和 App 保持开着，其他设备才找得到主设备。</p>}</>}
    {!linked && localClient?.bridge?.createDeviceLinkCode && onLink && <Button onClick={() => onLink(true)}>关联一台设备</Button>}
  </>;
}
