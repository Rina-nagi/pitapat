import React from 'react';
import { createRoot } from 'react-dom/client';
import '../src/login.css';
import LoginDialog from '../src/LoginDialog.jsx';
import LoginFlow from '../src/LoginFlow.js';
import { createLoginTransport } from '../src/loginTransport.js';

const requests = [];
const device = { id: 'local', kind: 'local', name: '示例电脑', state: 'ready', capabilities: ['login', 'login-custom-providers'] };
const provider = { id: 'sample-custom', name: '示例自定义服务商', custom: true, loggedIn: true, credential: 'key', authTypes: ['api_key'], api: 'openai-completions', baseUrl: 'https://example.test/v1' };
let models = [
  { id: 'sample-image-model', name: '示例看图模型', reasoning: true, input: ['text', 'image'] },
  { id: 'sample-text-model', name: '示例文字模型', reasoning: true, input: ['text'] },
];
if (new URLSearchParams(location.search).get('model') === 'text') models.reverse();
const client = {
  deviceId: 'local', revision: () => 0, device: () => device, subscribe: () => () => {}, connection: async () => ({}), bridge: {},
  async api(route, options = {}) {
    requests.push({ route, method: options.method || 'GET', body: options.body });
    if (route === '/api/login/providers/sample-custom' && options.method === 'PUT') {
      models = models.map(model => options.body.models.find(saved => saved.id === model.id) || model);
      return { provider: { ...provider, ...options.body } };
    }
    if (route === '/api/login/providers') return { pi: { available: true }, providers: [provider] };
    if (route.startsWith('/api/login/models?')) return { models };
    if (route === '/api/login/state') return { active: null, last: null, links: [] };
    if (route === '/api/window-open-options') return { workspaces: [{ workspace: 'sample' }] };
    throw Error('Unexpected sample API: ' + route);
  },
};
const transport = createLoginTransport(client, options => {
  options.onEvent({ type: 'login_state', active: null, last: null, links: [] });
  return { close() {} };
});
const workspaces = [{ id: 'sample', displayName: '示例工作区', windows: [] }];
const windows = {};
const flow = new LoginFlow({ client, transport, workspaces, windows, workspaceId: 'sample' });
window.customProviderSample = { flow, requests, state: () => flow.snapshot() };
window.addEventListener('error', event => { window.customProviderSample.error = event.message; });
createRoot(document.getElementById('root')).render(<LoginDialog flow={flow} workspaces={workspaces} windows={windows} skipDevice onClose={() => {}} />);
