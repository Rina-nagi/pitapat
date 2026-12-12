import { createRetainedSelection } from './retainedSelection.js';

export const voiceSettingsRoute = '/api/voice/settings';
export const voiceProviderRoute = id => `/api/voice/providers/${encodeURIComponent(id)}`;
const MODEL_POLL_MS = 1000;

export function createVoiceSettingsReader(api, enabled) {
  const store = createRetainedSelection({ revision: () => api, initial: { failed: !enabled, models: null }, cacheLimit: 0,
    project: ({ data, failed, models }) => ({ settings: data, failed, models }) });
  let timer, disposed = false;
  store.select(api);
  function schedule(models) {
    clearTimeout(timer);
    if (!disposed && models?.state === 'downloading') timer = setTimeout(pollModels, MODEL_POLL_MS);
  }
  function pollModels() {
    void store.run('models', async ({ signal, readStep, publish }) => {
      publish({ models: await readStep(() => api('/api/voice/models', { cache: 'no-store', signal })) });
    }).finally(() => schedule(store.snapshot().models));
  }
  function accept({ models, changed, ...settings }) {
    store.update({ data: settings, failed: false, ...(models ? { models } : {}) });
    schedule(store.snapshot().models);
  }
  function read() {
    if (!enabled) return undefined;
    store.update({ failed: false });
    return store.run('settings', async ({ signal, readStep, commit }) => {
      const { models, changed, ...settings } = await readStep(() => api(voiceSettingsRoute, { cache: 'no-store', signal }));
      commit(settings, { failed: false, models });
      schedule(models);
    }, { replace: true, onError: (_error, { publish }) => publish({ failed: true }) });
  }
  return {
    read, accept, subscribe: store.subscribe, snapshot: store.snapshot,
    dispose() { disposed = true; clearTimeout(timer); store.dispose(); },
  };
}
