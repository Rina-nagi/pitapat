import React, { useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import WindowSettings from '../src/WindowSettings.jsx';
import LoginDialog from '../src/LoginDialog.jsx';
import LoginFlow from '../src/LoginFlow.js';
import Onboarding from '../src/Onboarding.jsx';
import useOnboardingLogin from '../src/useOnboardingLogin.js';
import { onboardingProgress, initialOnboarding } from '../src/onboardingProgress.js';
import '../src/profile.css';
import '../src/login.css';
import '../src/onboarding.css';

const scene = new URLSearchParams(location.search).get('scene');
const device = { id: 'local', kind: 'local', name: '这台电脑', state: 'ready', enabled: true, capabilities: ['login'] };
const model = { provider: 'claude', authType: 'oauth', claudeAccountId: '', metered: false };
const workspaces = [{ id: 'companion', displayName: 'Companion', workDir: '/sample/companion', windows: [] }];
const calls = [], windows = {};
let mode = 'companion', main = '';
const client = { deviceId: 'local', revision: () => 0, device: () => device, subscribe: () => () => {}, async api(route, options = {}) {
  calls.push({ route, method: options.method || 'GET', body: options.body });
  if (route === '/api/workspaces') return { workspaces: workspaces.map(workspace => ({ ...workspace, windows: main ? [main] : [] })) };
  if (route === '/api/agents/status') return main ? { [main]: { runner: 'claude', launchReady: true } } : {};
  if (route === '/api/side-windows') return { sides: [] };
  if (route === '/api/login/providers') return { providers: [{ id: 'claude', name: 'Claude', authTypes: ['oauth'], loggedIn: true, installed: true }] };
  if (route === '/api/window-open-options') return { workspaces: [{ workspace: 'companion', threads: [], sideWindows: [], canOpen: { main: { ok: true }, side: { ok: false, error: '这里先建主窗' } } }] };
  if (route === '/api/projects?archived=all') return [];
  if (route.endsWith('/docs')) return { baseSource: 'app', docs: Object.fromEntries(['system', 'user', 'base', 'claude', 'agents'].map(key => [key, { key, state: 'missing' }])) };
  if (route.endsWith('/seat')) return { workspace: 'companion', modelProvider: 'claude', claudeHomeExplicit: false, compactKind: mode, wakeItems: [], capabilities: { wakeItems: true } };
  if (route.endsWith('/settings')) { mode = options.body.compactKind; return { compactKind: mode }; }
  if (route === '/api/main-agent') return { workspace: 'companion', window: main, problem: null };
  if (route === '/api/login') { main = 'sample-main'; mode = options.body.compactKind || 'companion'; return { loginId: 'sample-login' }; }
  if (route === '/api/login/state') return { last: { type: 'login_completed', loginId: 'sample-login', windowId: main } };
  throw Error('Unconfigured sample API: ' + route);
} };
if (scene === 'onboarding') onboardingProgress.save({ ...initialOnboarding(), deviceId: 'local', workspaceId: 'companion', step: 'build', model });
window.handoffSample = { calls, mode: () => mode, record: () => onboardingProgress.read() };
function Sample() {
  const [compactKind, setCompactKind] = useState('work-companion');
  const login = useOnboardingLogin();
  const record = useSyncExternalStore(onboardingProgress.subscribe, onboardingProgress.read, onboardingProgress.read);
  const [flow] = useState(() => {
    const value = new LoginFlow({ client, workspaces, workspaceId: 'companion', transport: { subscribe: () => () => {}, providers: () => client.api('/api/login/providers'), start: body => client.api('/api/login', { method: 'POST', body }), state: () => client.api('/api/login/state') } });
    value.update({ step: 3, provider: 'claude', authType: 'oauth', connectionMethod: 'account', compactKind: 'work-companion' });
    return value;
  });
  const mobile = scene === 'mobile-settings';
  return <main className={mobile ? 'mobile-shell' : 'desktop'}>
    {scene === 'onboarding' ? <Onboarding record={record} client={client} devices={[device]} source={{ retry() {} }} login={login} save={onboardingProgress.save} onReady={() => { window.handoffSample.ready = true; }} onHome={() => {}} /> : scene === 'new-window' ? <LoginDialog flow={flow} workspaces={workspaces} windows={windows} skipDevice onClose={() => {}} /> : <WindowSettings mobile={mobile} name="Companion" runner="claude" transport="local" provider="claude" capabilities={{ modelRequired: false }} launchReady client={client} windowId="sample-main" permissions="ask" localMcp compactKind={compactKind} onSave={async body => { calls.push(body); setCompactKind(body.compactKind); return body; }} onClose={() => {}} />}
    {login.dialog && <LoginDialog {...login.dialog} onClose={login.dialog.onClose} />}
  </main>;
}
createRoot(document.getElementById('root')).render(<Sample />);
