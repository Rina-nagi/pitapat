import { createRetainedSelection } from './retainedSelection.js';
import { windowSwitchErrorText } from './login-text.js';

export const favoriteKey = brain => JSON.stringify([brain.runner, brain.provider, brain.model || '', brain.account || '']);
export const emptyFavorites = { table: null, reading: true, error: '' };

export function createBrainFavoritesStore(client, windowId) {
  const store = createRetainedSelection({ revision: () => client.revision(), cacheLimit: 0, initial: { error: '' },
    project: state => ({ table: state.data, reading: state.readKind === 'read', action: state.readKind, error: state.error }) });
  store.select(windowId);
  const readTable = async readStep => {
    const value = await readStep(() => client.api('/api/brain-favorites', { cache: 'no-store' }));
    if (!Array.isArray(value.favorites) || !Array.isArray(value.candidates)) throw Error('Invalid favorites response');
    return value;
  };
  const clearError = () => store.update({ error: '' });
  const change = write => {
    clearError();
    return store.run('write', async ({ readStep, commit }) => {
      try { await write(readStep); }
      catch (error) {
        if (error.code !== 'favorites_full') throw error;
        const table = await readTable(readStep), hidden = table.hidden;
        commit(table, { error: `常用模型最多 12 个${hidden > 0 ? `，另有 ${hidden} 个所在的账号没登录，登录后才能看到、删掉` : ''}` });
        return;
      }
      commit(await readTable(readStep));
    }, { onError: (_, { publish }) => publish({ error: '没能确认常用模型已保存，列表保持原样，请重新读取后再试。' }) });
  };
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, dispose: store.dispose, clearError,
    read() {
      clearError();
      return store.run('read', async ({ readStep, commit }) => commit(await readTable(readStep)), {
        onError: (_, { publish }) => publish({ error: '读不到常用模型，请重新读取。' }),
      });
    },
    add(brain) { return change(readStep => readStep(() => client.api('/api/brain-favorites', { method: 'POST', body: { brain } }))); },
    remove(id) {
      return change(async readStep => {
        try { await readStep(() => client.api(`/api/brain-favorites/${encodeURIComponent(id)}`, { method: 'DELETE' })); }
        catch (error) { if (error.status !== 404 || error.code !== 'not_favorite') throw error; }
      });
    },
    switchTo(brain, carry, onSwitched) {
      clearError();
      return store.run(`switch:${favoriteKey(brain)}`, async ({ readStep }) => {
        const result = await readStep(() => client.api(`/api/agents/${encodeURIComponent(windowId)}/brain-favorites/switch`, { method: 'POST', body: { brain, ...(carry ? { carry } : {}) } }));
        onSwitched(result);
      }, { onError: (error, { publish }) => publish({ error: windowSwitchErrorText(error) }) });
    },
  };
}
