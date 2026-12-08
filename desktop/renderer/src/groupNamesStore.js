import { createRetainedSelection } from './retainedSelection.js';

export const emptyGroupNames = { names: null, loaded: false, error: '' };

export function createGroupNamesStore(client) {
  const store = createRetainedSelection({ revision: () => client.revision(), initial: emptyGroupNames, cacheLimit: 0,
    project: ({ names, loaded, error }) => ({ names, loaded, error }) });
  let connection = null, pending = false;
  const saved = names => ({ names, loaded: true, error: '' });
  const refresh = () => {
    if (!connection || pending) return;
    return store.run('names', async ({ readStep, commit }) => {
      const names = await readStep(() => client.readGroupNames());
      commit(names, saved(names));
    }, { replace: true, onError: (error, { publish }) => publish({ error: `群名没读到：${error.message || '请稍后重试。'}` }) });
  };
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, refresh,
    setContext(ready, shown) {
      const revision = ready ? client.revision() : null;
      const changed = revision !== (connection?.revision ?? null);
      if (changed) {
        connection = ready ? { revision } : null;
        store.select(revision);
      }
      if (ready && (changed || shown)) refresh();
    },
    async rename(group, name) {
      if (!connection) throw new Error('连上这台设备以后才能改名。');
      if (pending) throw new Error('正在保存群名，请稍候。');
      const started = connection;
      pending = true; store.select(started.revision);
      try {
        const names = await client.renameGroupName(group, name);
        if (started !== connection || started.revision !== client.revision()) throw new Error('连接已改变，请重新读取群名。');
        store.update(saved(names));
      } finally { pending = false; if (started !== connection) refresh(); }
    },
    dispose() { connection = null; store.dispose(); },
  };
}
