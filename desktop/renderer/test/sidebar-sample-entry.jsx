import React from 'react';
import { createRoot } from 'react-dom/client';
import SidePanel, { setSidePanelVisible } from '../src/SidePanel.jsx';
import DeviceLogs from '../src/DeviceLogs.jsx';
import { sidebarSampleData } from './sidebar-sample-data.mjs';

let root, host;
window.showSidebarProbe = kind => {
  root?.unmount(); host?.remove();
  document.getElementById('root').hidden = true;
  host = document.createElement('div'); document.body.append(host);
  root = createRoot(host);
  const data = sidebarSampleData();
  const client = {
    deviceId: 'sidebar-probe', device: () => ({ state: 'ready', enabled: true, capabilities: [] }), revision: () => 1,
    api: async () => ({ entries: [{ seq: 1, ts: '2026-10-26T16:00:00Z', level: 'info', agent: null, text: '合成日志，后台没有实际操作。' }], oldest: 1, newest: 1 }),
  };
  if (kind === 'file') {
    setSidePanelVisible(client.deviceId, true);
    const room = React.createRef();
    root.render(<div ref={room} className="side-panel-workspace" style={{ height: 'calc(100vh - 24px)' }}><SidePanel client={client} active narrow room={room} onOpenChange={() => {}} onActivate={() => {}} /></div>);
  } else if (kind === 'logs') {
    root.render(<div className="device-page"><section className="device-section"><DeviceLogs client={client} enabled revision={1} agents={data.agents} workspaces={data.workspaces} /></section></div>);
  } else throw Error('Unknown sidebar probe: ' + kind);
};
window.closeSidebarProbe = () => { root?.unmount(); host?.remove(); root = host = null; document.getElementById('root').hidden = false; };
