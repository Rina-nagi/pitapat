import { subscribeSSE } from './sse.js';
import deviceAccess from './linkedDeviceAccess.mjs';

export const loginAccess = device => deviceAccess[device?.kind]?.login.allowed === false ? 'linked_device'
  : device?.capabilities?.includes('login') === true ? 'allowed' : 'no_login_capability';
export const canLogin = device => loginAccess(device) === 'allowed';
export const loginReady = device => canLogin(device) && device.enabled !== false && device.state === 'ready';

export function createLoginTransport(client, stream = subscribeSSE) {
  const read = route => client.api(route, { cache: 'no-store' });
  return {
    providers: () => read('/api/login/providers'),
    models: async provider => (await read(`/api/login/models?provider=${encodeURIComponent(provider)}`)).models,
    addProvider: async body => (await client.api('/api/login/providers', { method: 'POST', body })).provider,
    updateProvider: async (provider, body) => (await client.api(`/api/login/providers/${encodeURIComponent(provider)}`, { method: 'PUT', body })).provider,
    deleteProvider: provider => client.api(`/api/login/providers/${encodeURIComponent(provider)}`, { method: 'DELETE' }),
    probeModels: async body => (await client.api('/api/login/models/probe', { method: 'POST', body })).models,
    start: body => client.api('/api/login', { method: 'POST', body }),
    relogin: body => client.api('/api/login/relogin', { method: 'POST', body }),
    state: () => read('/api/login/state'),
    answer: (id, value) => client.api(`/api/login/prompts/${encodeURIComponent(id)}`, { method: 'POST', body: { value } }),
    cancelPrompt: id => client.api(`/api/login/prompts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    cancel: id => client.api(`/api/login/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    subscribe(onEvent, onState) {
      let subscription, epoch = 0;
      const restart = () => {
        const current = ++epoch, revision = client.revision();
        subscription?.close(); subscription = null;
        if (!loginReady(client.device())) { onState('offline'); return; }
        subscription = stream({ route: '/api/login/events', getConnection: client.connection,
          onEvent: event => { if (current === epoch && revision === client.revision()) onEvent(event); },
          onState: state => { if (current === epoch && revision === client.revision()) onState(state); },
        });
      };
      const unsubscribe = client.subscribe(restart);
      restart();
      return () => { epoch++; subscription?.close(); unsubscribe(); };
    },
  };
}
