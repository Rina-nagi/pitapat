import { createDeviceReadSelection } from './deviceReadSelection.js';

export function createWorkspaceFallbackReader(client, route) {
  const config = createDeviceReadSelection(client, { initial: { config: null, error: '' }, project: ({ config, error, data }) => ({ config, error, refreshed: data }) });
  const catalog = createDeviceReadSelection(client, { initial: { providers: null, loading: false, error: '' }, project: ({ providers, loading, error }) => ({ providers, loading, error }) });
  config.select(route); catalog.select('/api/main-agent/brains');
  return {
    subscribeConfig: config.subscribe, subscribeCatalog: catalog.subscribe,
    updateFallback(fallback) { config.update({ config: { ...config.snapshot().config, fallback } }); },
    async reload(prefix = '') {
      let loaded = false;
      await config.run('config', async ({ readStep, publish, commit }) => {
        publish({ error: '' });
        const result = await readStep(() => client.api(route));
        if (!Object.hasOwn(result, 'fallback') || !Array.isArray(result.swaps)) throw Error('备用模型设置读不到。');
        commit(result, { config: result, error: '' }); loaded = true;
      }, { replace: true, failure: error => ({ error: prefix + (error.name === 'AbortError' ? '备用模型设置读不到。' : error.message) }) });
      return loaded;
    },
    catalog() {
      return catalog.run('catalog', async ({ readStep, publish, commit }) => {
        publish({ loading: true, error: '' });
        const result = await readStep(() => client.api('/api/main-agent/brains'));
        if (!Array.isArray(result.providers)) throw Error('模型清单读不到。');
        commit(result.providers, { providers: result.providers, loading: false });
      }, { replace: true, failure: error => error.name === 'AbortError' ? { loading: false } : { providers: null, loading: false, error: error.message } });
    },
    dispose() { config.dispose(); catalog.dispose(); },
  };
}
