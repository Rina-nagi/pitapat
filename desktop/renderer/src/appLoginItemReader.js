import { createRetainedSelection } from './retainedSelection.js';

export const emptyLoginItem = { loginItem: null, loginError: '' };

export function createAppLoginItemReader(bridge) {
  const store = createRetainedSelection({ revision: () => bridge, initial: emptyLoginItem, cacheLimit: 0,
    project: ({ loginItem, loginError }) => ({ loginItem, loginError }) });
  store.select(bridge);
  const request = action => store.run('login-item', async ({ readStep, commit }) => {
    const reply = await readStep(action);
    if (!reply?.ok) throw new Error('没能读到这台 App 的开机设置，请重新读取。');
    commit(reply.value, { loginItem: reply.value, loginError: '' });
  }, { replace: true, onError: (_error, { publish }) => publish({ loginError: '没能读到这台 App 的开机设置，请重新读取。' }) });
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, dispose: store.dispose,
    read: () => bridge?.getAppLoginItem && request(() => bridge.getAppLoginItem()),
    set: enabled => request(() => bridge.setAppLoginItem(enabled)),
  };
}
