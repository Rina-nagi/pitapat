import React from 'react';
import { createRoot } from 'react-dom/client';
import RenameDialog from '../src/RenameDialog.jsx';
import AvatarEditor from '../src/AvatarEditor.jsx';
import SidebarCreateDialog from '../src/SidebarCreateDialog.jsx';
import TelegramPairingDialog from '../src/TelegramPairingDialog.jsx';
import Inspector from '../src/Inspector.jsx';
import AddDeviceDialog from '../src/AddDeviceDialog.jsx';
import BrowserPanel from '../src/BrowserPanel.jsx';
import useBrowserState from '../src/useBrowserState.js';
import { useBrowserActions } from '../src/browserActions.js';
import { threePaneStyle } from '../src/threePaneLayout.js';

function LiveBrowserPanel(props) {
  const browser = useBrowserState(props.bridge), actions = useBrowserActions(browser.state.loading);
  return <BrowserPanel {...props} state={browser.state} stateError={browser.error} actions={actions} />;
}

const noop = () => {}, asyncNoop = async () => {};
const scene = new URLSearchParams(location.search).get('scene');
const bridge = { getBrowserState: async () => ({ url: 'about:blank', title: '样张浏览器', canGoBack: true }), onBrowserState: () => noop, showBrowser: asyncNoop, hideBrowser: asyncNoop, setBrowserBounds: asyncNoop, navigateBrowser: asyncNoop, goBackBrowser: asyncNoop, reloadBrowser: asyncNoop, stopBrowser: asyncNoop };
const panels = {
  rename: <RenameDialog name="示例助手" onSave={asyncNoop} onClose={noop} />,
  avatar: <AvatarEditor name="示例助手" onSave={asyncNoop} onClose={noop} />,
  create: <SidebarCreateDialog kind="workspace" connected onCreateWorkspace={asyncNoop} onClose={noop} />,
  telegram: <TelegramPairingDialog name="示例助手" onRead={async () => ({ available: true, state: 'disconnected' })} onConnect={asyncNoop} onDisconnect={asyncNoop} onOpenLink={noop} onClose={noop} />,
  inspector: <div className="desktop inspector-open" style={threePaneStyle}><Inspector workspaces={[]} sideWindows={[]} open orders={[]} api={async () => []} refreshOrders={noop} onClose={noop} /></div>,
  'add-device': <AddDeviceDialog source={{ add: asyncNoop }} devices={[]} deviceClient={noop} onClose={noop} />,
  browser: <LiveBrowserPanel bridge={bridge} active agents={{}} avatars={{}} />,
};
createRoot(document.getElementById('root')).render(panels[scene]);
