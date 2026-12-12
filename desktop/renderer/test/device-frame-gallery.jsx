import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import DevicePage from '../src/DevicePage.jsx';
import DeviceUsage, { UsageSummary } from '../src/DeviceUsage.jsx';
import UsageDetails from '../src/UsageDetails.jsx';
import UsageBalances from '../src/UsageBalances.jsx';
import ResidentServices from '../src/ResidentServices.jsx';
import GlobalSettingsPage from '../src/GlobalSettingsPage.jsx';
import PhonePage from '../src/PhonePage.jsx';
import DeviceProviderDeleteDialog, { useProviderDelete } from '../src/DeviceProviderDeleteDialog.jsx';
import TelegramPairingDialog from '../src/TelegramPairingDialog.jsx';
import WindowSettings from '../src/WindowSettings.jsx';
import MobileDashboard from '../mobile/MobileDashboard.jsx';
import MobileSettings from '../mobile/MobileSettings.jsx';
import MobileWelcome from '../mobile/MobileWelcome.jsx';
import LoginDialog from '../src/LoginDialog.jsx';
import LoginFlow from '../src/LoginFlow.js';
import { loginImportScene } from './login-import-scenes.mjs';
import { kind, mobile, crew, client, noop, calls, balances } from './device-frame-fixture.mjs';

function LoginScene() {
  const [scene] = useState(() => {
    const scene = loginImportScene(kind === 'api-choice' ? 'api-settings' : kind, LoginFlow);
    if (kind === 'api-choice') scene.flow.update({ busy: true, prompt: { id: 'choice', type: 'select', message: '测试没通过，请选择下一步。', options: ['retry', 'store', 'cancel'].map(id => ({ id })) } });
    return scene;
  });
  return <LoginDialog {...scene.props} flow={scene.flow} onClose={noop} />;
}
const sampleProvider = { id: 'sample', name: '合成服务商', custom: true };
const blockedDeleteClient = { api: async () => { throw Object.assign(Error('synthetic'), { code: 'provider_in_use', windows: [{ id: 'one', name: '样鼠的主窗' }, { id: 'two', name: '样鼠 · 很长的副窗线名用于检查窄窗换行' }] }); } };

function ProviderDeleteScene() {
  const deletion = useProviderDelete(blockedDeleteClient, noop);
  React.useLayoutEffect(() => { deletion.open(sampleProvider); }, []);
  return deletion.target && <DeviceProviderDeleteDialog row={sampleProvider} {...deletion.dialog} onChangeBrain={noop} />;
}

function Scene() {
  if (kind === 'welcome') return <MobileWelcome session={{ phase: 'welcome', standalone: true }} onPair={noop} />;
  if (kind === 'dashboard') return <MobileDashboard view="home" client={client} crew={crew} connected active onSelect={noop} />;
  if (kind === 'settings') return <MobileSettings client={client} connected profile={crew.profile} crew={crew} />;
  if (kind === 'window-settings') return <WindowSettings mobile name="样鼠" runner="pi" transport="local" model="sample-model" launchReady permissions="ask" kimiCu compactKind="work" lifetick={false} idleShutdown={false} wakeMessage="看看今天的计划" washRule={{ modes: ['tokens', 'compactions'] }} autoWash={{ enabled: true, by: 'tokens', limit: 300000 }} autoWashActive onSave={noop} onClose={noop} />;
  if (kind === 'device') return <MobileDashboard view="device" scrollTops={new Map()} client={client} crew={crew} connected active onSelect={noop} />;
  if (kind === 'usage' || kind === 'upgrade') return <div className="device-page"><DeviceUsage client={client} agents={crew.agents} connected visible mobile={mobile} revision={1} health={{ capabilities: kind === 'upgrade' ? [] : ['usage'] }} detail={false} onDetail={noop} /></div>;
  if (kind === 'calls') return <div className="device-page"><section className="device-usage"><h2>API · 按次详情</h2><UsageDetails data={calls} agents={crew.agents} enabled={false} summary={<UsageSummary total={calls.total} />} /></section></div>;
  if (kind === 'balances') return <div className="device-page"><UsageBalances state={balances} connected enabled onRefresh={noop} /></div>;
  if (kind.startsWith('services')) return <div className="device-page"><ResidentServices client={client} connected /></div>;
  if (kind === 'global') return <GlobalSettingsPage api={client.api} workspaces={crew.workspaces} agents={crew.agents} crew={crew} homeEnabled={false} disabled={false} />;
  if (kind === 'phone') return <PhonePage client={client} />;
  if (kind === 'delete') return <ProviderDeleteScene />;
  if (kind === 'telegram-connected') return <TelegramPairingDialog name="样鼠" onRead={crew.readTelegram} onConnect={noop} onDisconnect={noop} onOpenLink={noop} onClose={noop} />;
  if (kind === 'backend' || kind === 'backend-down') return <DevicePage client={client} {...crew} active />;
  return <LoginScene />;
}
createRoot(document.getElementById('root')).render(mobile && kind !== 'welcome' ? <div className="mobile-shell"><Scene /></div> : <div style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}><Scene /></div>);
