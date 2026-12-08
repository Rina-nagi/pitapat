import { createRetainedSelection } from './retainedSelection.js';

const error = '读不到这台的关联状态，请重新读取。';
export function createDeviceLinkRead(bridge) {
  const store = createRetainedSelection({ revision: () => 0, initial: { error: '' }, project: state => ({ status: state.data, error: state.error }) });
  return {
    subscribe: store.subscribe, dispose: store.dispose,
    read() {
      store.select(bridge, { reset: true, patch: { error: '' } });
      return store.run('link', async ({ readStep, commit, publish }) => {
        const reply = await readStep(() => bridge.getDeviceLink());
        if (reply?.ok) commit(reply.value);
        else publish({ error: reply?.error?.message || error });
      }, { onError: (_, { publish }) => publish({ error }) });
    },
  };
}
