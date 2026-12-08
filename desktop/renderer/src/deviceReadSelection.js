import { createRetainedSelection } from './retainedSelection.js';

const connectionChanged = () => Object.assign(Error('设备连接已改变，请重试。'), { name: 'AbortError' });

export function createDeviceReadSelection(client, { initial, project }) {
  const revision = () => client.revision?.();
  const store = createRetainedSelection({ revision, initial, project, cacheLimit: 1 });
  let key, generation, watch;

  function stopWatching() {
    const unsubscribe = watch?.unsubscribe;
    watch = null;
    unsubscribe?.();
  }

  function select(selection, options) {
    stopWatching();
    generation = revision();
    key = { selection };
    store.select(key, options);
  }

  function settleConnectionChange(failure) {
    if (generation === revision()) return;
    stopWatching();
    generation = revision();
    key = { ...key };
    store.select(key, { patch: failure?.(connectionChanged()) });
  }

  function run(kind, read, { replace, failure } = {}) {
    if (watch && !replace) return;
    stopWatching();
    settleConnectionChange();
    const current = { unsubscribe: client.subscribe?.(() => settleConnectionChange(failure)) };
    watch = current;
    return store.run(kind, read, { replace, onError: failure && ((error, { publish }) => publish(failure(error))) }).finally(() => {
      if (watch !== current) return;
      settleConnectionChange(failure);
      stopWatching();
    });
  }

  return {
    select, run, snapshot: store.snapshot, subscribe: store.subscribe, update: store.update,
    dispose() { stopWatching(); store.dispose(); },
  };
}
