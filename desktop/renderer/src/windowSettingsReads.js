import { createRetainedSelection } from './retainedSelection.js';
import { readWakeFiles, wakeFilesError } from './wakeFiles.js';

export const emptyWakeFiles = { wakeItems: null, wakeError: '' };
export const emptyInstallation = { installed: null, checking: true, checkError: '' };

export function createWakeFilesReader(client, windowId) {
  const store = createRetainedSelection({ revision: () => client, initial: emptyWakeFiles, cacheLimit: 0,
    project: ({ wakeItems, wakeError }) => ({ wakeItems, wakeError }) });
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, dispose: store.dispose,
    edit(wakeItems) { store.update({ wakeItems, wakeError: '' }); },
    error(wakeError) { store.update({ wakeError }); },
    read() {
      store.select(windowId, { reset: true, patch: emptyWakeFiles });
      return store.run('wake-files', async ({ readStep, commit }) => {
        const items = await readStep(() => readWakeFiles(client, windowId));
        commit(items, { wakeItems: items });
      }, { onError: (error, { publish }) => publish({ wakeError: wakeFilesError(error) }) });
    },
  };
}

export function createProviderLabelReader(client, provider) {
  const store = createRetainedSelection({ revision: () => client.revision(), cacheLimit: 0, project: state => state.data });
  store.select(provider);
  return {
    subscribe: store.subscribe, dispose: store.dispose,
    read: () => store.run('provider-label', async ({ readStep, commit }) => {
      const result = await readStep(() => client.api('/api/login/providers'));
      const row = result.providers?.find(item => item.id === provider);
      if (typeof row?.name === 'string') commit({ id: provider, name: row.name, ...(Array.isArray(row.accounts) ? { accounts: row.accounts } : {}) });
    }),
  };
}

export function createInstallationReader(windowId, request) {
  const store = createRetainedSelection({ revision: () => request, initial: { checkError: '' }, cacheLimit: 0,
    project: ({ data, checkError, readKind }) => ({ installed: data, checking: readKind !== null, checkError }) });
  store.select(windowId);
  return {
    subscribe: store.subscribe, dispose: store.dispose,
    read() {
      store.update({ checkError: '' });
      return store.run('installation', async ({ readStep, commit }) => {
        const status = await readStep(request);
        if (typeof status?.installed !== 'boolean') throw Error('无法读取 KimiCU 安装状态。');
        commit(status.installed);
      }, { replace: true, onError: (error, { commit }) => commit(null, { checkError: error.message || '检测失败，请重试。' }) });
    },
  };
}
