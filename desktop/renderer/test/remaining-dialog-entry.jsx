import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import AddDeviceDialog from '@source/AddDeviceDialog.jsx';
import DeviceKeyDialog from '@source/DeviceKeyDialog.jsx';
import DeviceProviderDialog from '@source/DeviceProviderDialog.jsx';
import DeviceProviderDeleteDialog, { useProviderDelete } from '@source/DeviceProviderDeleteDialog.jsx';
import RestartBackendDialog from '@source/RestartBackendDialog.jsx';
import AgentConfirmDialog from '@source/AgentConfirmDialog.jsx';
import { RestartServiceDialog } from '@source/ResidentServices.jsx';
import PhoneConfirmDialog from '@source/PhoneConfirmDialog.jsx';
import WindowSettings from '@source/WindowSettings.jsx';
import AvatarEditor from '@source/AvatarEditor.jsx';
import TelegramPairingDialog from '@source/TelegramPairingDialog.jsx';
import SidebarCreateDialog from '@source/SidebarCreateDialog.jsx';
import RemainingDialogParents from './remaining-dialog-parents.jsx';

const noop = () => {};
const device = { id: 'sample', kind: 'local', state: 'ready', enabled: true, capabilities: ['login'] };
const client = { deviceId: device.id, device: () => device, revision: () => 1, subscribe: () => noop };
const provider = { id: 'sample-provider', name: '示例服务商', authTypes: ['api_key'], custom: true, loggedIn: true, credential: 'key', baseUrl: 'https://example.test/v1', api: 'openai-completions', windows: 1 };
let root, host, serial = 0;

function Fixture({ kind, state, options }) {
  const [visible, setVisible] = useState(true);
  const close = () => { state.closed++; setVisible(false); };
  const write = (...args) => { state.writes.push(args.map(value => value instanceof Blob ? { imageBytes: value.size } : value)); return new Promise((resolve, reject) => { window.resolveProbe = resolve; window.rejectProbe = () => reject(Error('合成的保存失败')); }); };
  const [transport] = useState(() => {
    let receive;
    return {
      providers: async () => ({ pi: { available: true }, providers: [provider] }),
      models: async () => [{ id: 'sample-model', name: '示例模型', contextWindow: 64000 }],
      subscribe(event, status) { receive = event; status('connected'); return noop; },
      start: async () => ({ loginId: 'sample-login' }),
      state: async () => ({ active: { loginId: 'sample-login', notifications: [], prompts: [{ promptId: 'sample-prompt', prompt: { type: 'secret', message: 'Enter key' } }] }, last: null, links: [] }),
      showRetry: () => receive({ type: 'login_prompt', loginId: 'sample-login', promptId: 'retry-choice', prompt: { type: 'select', message: '再试？', options: [{ id: 'retry', label: 'Retry' }] } }),
      answer: async (promptId, value) => {
        state.writes.push([promptId, value]);
        if (promptId === 'retry-choice') {
          receive({ type: 'login_prompt_closed', loginId: 'sample-login', promptId });
          receive({ type: 'login_prompt', loginId: 'sample-login', promptId: 'new-key', prompt: { type: 'secret', message: '请输入另一把钥匙' } });
          await new Promise((_, reject) => { window.rejectSwapAnswer = () => reject(Error('合成的回执未到')); });
        }
        return { ok: true };
      },
      cancel: async () => { receive({ type: 'login_cancelled', loginId: 'sample-login' }); return { ok: true }; },
    };
  });
  if (!visible) return null;
  const shared = { onClose: close };
  if (kind === 'add-device') return <AddDeviceDialog {...shared} source={{ add: write }} devices={[]} deviceClient={noop} />;
  if (kind === 'key') {
    window.showSwapRetry = transport.showRetry;
    return <DeviceKeyDialog {...shared} client={client} deviceName="样张电脑" row={provider} transport={transport} />;
  }
  if (kind === 'provider') return <DeviceProviderDialog {...shared} client={client} deviceName="样张电脑" row={provider} transport={transport} />;
  if (kind === 'delete') return <DeleteFixture write={write} close={close} />;
  if (kind === 'backend') return <RestartBackendDialog {...shared} name="样张电脑" agents={{ sample: { transport: 'local', state: 'busy', displayName: '示例助手' } }} onConfirm={write} />;
  if (kind === 'agent-stop' || kind === 'agent-restart') return <AgentConfirmDialog {...shared} name="示例助手" agent={{ turn: null }} action={kind === 'agent-stop' ? 'abort' : 'restart'} onConfirm={write} />;
  if (kind === 'service') return <RestartServiceDialog {...shared} service={{ name: '示例服务' }} onConfirm={write} />;
  if (kind === 'phone-enable' || kind === 'phone-revoke') return <PhoneConfirmDialog confirmation={kind === 'phone-enable' ? { kind: 'enable', url: 'https://sample.example.test/' } : { kind: 'revoke', phone: { name: '示例手机' } }} pending={false} onCancel={close} onConfirm={write} />;
  if (kind === 'settings') return <WindowSettings {...shared} mobile={!!options.mobile} name="示例助手" runner="pi" transport="local" capabilities={{ idleShutdown: true }} model="示例模型" launchReady permissions="ask" localMcp kimiCu compactKind="work" lifetick={false} idleShutdown={false} wakeMessage="看看今天的计划" washRule={{ modes: ['tokens', 'compactions'] }} autoWash={{ enabled: true, by: 'tokens', limit: 300000 }} autoWashActive onSave={write} onReadKimiCu={async () => ({ installed: true })} />;
  if (kind === 'avatar') return <AvatarEditor {...shared} name="示例助手" onSave={write} />;
  if (kind === 'telegram') return <TelegramPairingDialog {...shared} name="示例助手" onRead={async () => ({ state: 'disconnected' })} onConnect={write} onDisconnect={write} onOpenLink={noop} />;
  if (kind === 'workspace' || kind === 'group') return <SidebarCreateDialog {...shared} kind={kind === 'workspace' ? 'workspace' : 'group'} connected deviceName="样张电脑" agents={{ sample: { displayName: '示例助手' } }} onCreateWorkspace={write} onRequestMeeting={write} />;
  throw Error('Unknown scene: ' + kind);
}
function DeleteFixture({ write, close }) {
  const deletion = useProviderDelete({ api: () => write(provider.id) }, noop);
  React.useLayoutEffect(() => { deletion.open(provider); }, []);
  const wasOpen = React.useRef(false);
  React.useEffect(() => {
    if (deletion.target) wasOpen.current = true;
    else if (wasOpen.current) close();
  }, [deletion.target]);
  return deletion.target && <DeviceProviderDeleteDialog row={provider} {...deletion.dialog} />;
}
function mountHost(parent) {
  if (!parent) throw Error('Real App parent missing');
  if (!host) { host = document.createElement('div'); host.id = 'mou367-probe'; host.style.display = 'contents'; root = createRoot(host); }
  parent.appendChild(host);
}
window.mountProbe = (kind, options = {}) => {
  mountHost(document.querySelector(kind === 'avatar' ? '.desktop:not([hidden]) .private-caption .avatar-status' : '.desktop:not([hidden]), .mobile-shell'));
  const state = { closed: 0, writes: [] }; window.probeState = state;
  root.render(<Fixture key={++serial} kind={kind} options={options} state={state} />);
};
window.mountParentProbe = kind => {
  const selector = kind === 'retry-sidebar' ? '.desktop:not([hidden]) .sidebar-scroll' : kind === 'retry-menu' ? '.desktop:not([hidden]) .sidebar-bottom' : '.desktop:not([hidden])';
  mountHost(document.querySelector(selector));
  const state = { calls: [] }; window.parentProbe = state;
  root.render(<RemainingDialogParents key={++serial} kind={kind} state={state} />);
};
window.clearProbe = () => root?.render(null);
window.seedAvatar = async () => {
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 320;
  const context = canvas.getContext('2d'); context.fillStyle = '#ead9c3'; context.fillRect(0, 0, 320, 320);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  const transfer = new DataTransfer(); transfer.items.add(new File([blob], 'synthetic-avatar.png', { type: 'image/png' }));
  const picker = document.querySelector('#mou367-probe input[type=file]'); picker.files = transfer.files; picker.dispatchEvent(new Event('change', { bubbles: true }));
};
