import { createDeviceReadSelection } from './deviceReadSelection.js';

export const memoryVectorRoute = '/api/memory/vector-settings';
export function createMemoryVectorReader(client, connected) {
  const store = createDeviceReadSelection(client, { initial: { result: null, error: '' }, project: ({ result, error }) => ({ result, error }) });
  let timer;
  store.select(client.deviceId, { reset: true });
  function schedule(value) {
    clearTimeout(timer);
    if (value.configured && value.vectors.missing > 0 && !value.error) timer = setTimeout(() => read(false), 3000);
  }
  function read(fill) {
    if (!connected) return;
    store.update({ error: '' });
    return store.run('settings', async ({ signal, readStep, commit }) => {
      const settings = await readStep(() => client.api(memoryVectorRoute, { cache: 'no-store', signal }));
      commit(settings, { result: { settings, fill }, error: '' }); schedule(settings);
    }, { replace: true, failure: () => ({ error: '暂时读不到向量设置，请重试。' }) });
  }
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, read,
    acceptWrite(settings) { store.update({ result: { settings, fill: true }, error: '' }); schedule(settings); },
    pause() { clearTimeout(timer); store.select(client.deviceId, { reset: true, patch: { error: '' } }); },
    dispose() { clearTimeout(timer); store.dispose(); },
  };
}
