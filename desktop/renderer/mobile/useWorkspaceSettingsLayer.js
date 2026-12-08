import { useEffect, useRef, useState } from 'react';

export default function useWorkspaceSettingsLayer({ network, homeCrew }) {
  const [request, setRequest] = useState(null);
  const leave = useRef(null), closing = useRef(false);
  const client = request ? network.clients.get(request.deviceId) : undefined;
  const crew = client ? request.deviceId === 'home' ? homeCrew : network.states[request.deviceId] : undefined;
  const workspace = crew?.workspaces.find(item => item.id === request.workspaceId);
  const deviceState = request && network.devices.find(device => device.id === request.deviceId)?.state;
  // 切到后台时 webDeviceSource 把每台都标 offline，那不算掉线：回前台还是这一层、待保存的说明书还在。
  const lost = request && (!workspace || (deviceState === 'offline' && document.visibilityState === 'visible'));
  useEffect(() => { if (lost) setRequest(null); }, [lost]);
  const close = () => { closing.current = true; setRequest(null); };
  const back = keep => {
    closing.current = false;
    if (leave.current) leave.current(); else close();
    if (!closing.current) keep();
  };
  return {
    target: workspace ? { ...request, client, crew, workspace } : null,
    open: (deviceId, workspaceId, fromWindow = null) => setRequest({ deviceId, workspaceId, fromWindow }),
    close, back, leave,
  };
}
