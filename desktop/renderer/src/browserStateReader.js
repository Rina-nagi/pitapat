import { createRetainedSelection } from './retainedSelection.js';

export function createBrowserStateReader(scope, read, accept, fail) {
  const store = createRetainedSelection({ revision: () => scope, initial: { result: null }, cacheLimit: 0, project: state => state.result });
  store.select(scope);
  let delivered;
  store.subscribe(result => {
    if (!result || delivered === result) return;
    delivered = result;
    if (result.error) fail(result.error); else accept(result.value);
  });
  return {
    receive(value) { store.select(scope, { patch: { result: { value } } }); },
    start() {
      return store.run('browser', async ({ readStep, commit }) => {
        const value = await readStep(read);
        commit(value, { result: { value } });
      }, { onError(error, { publish }) { publish({ result: { error } }); } });
    },
    dispose: store.dispose,
  };
}
