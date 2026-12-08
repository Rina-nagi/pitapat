import { createDeviceReadSelection } from './deviceReadSelection.js';
import { externalRoute } from './memoryExternalApi.js';
import { memoryOffline } from './memoryEntryPresentation.js';

export const switchError = error => typeof error.status === 'number' ? error.message : memoryOffline;
export const initialSwitches = { values: null, saving: false, error: '', notice: '' };

export function createMemoryWorkspaceSwitchReader(client, workspaceId, section, route) {
  const store = createDeviceReadSelection(client, { initial: initialSwitches, project: ({ values, saving, error, notice }) => ({ values, saving, error, notice }) });
  const external = createDeviceReadSelection(client, { initial: {}, project: state => state.data });
  const selection = JSON.stringify([workspaceId, section]);
  store.select(selection); external.select(selection);
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, subscribeExternal: external.subscribe, update: store.update,
    read() {
      void store.run('switches', async ({ signal, readStep, commit }) => {
        const values = await readStep(() => client.api(route, { cache: 'no-store', signal }));
        commit(values, { ...initialSwitches, values });
      }, { failure: error => ({ ...initialSwitches, error: switchError(error) }) });
      void external.run('external', async ({ signal, readStep, commit }) => {
        const summary = await readStep(() => client.api(externalRoute(workspaceId), { cache: 'no-store', signal }));
        commit(summary.connectedAt);
      });
    },
    dispose() { store.dispose(); external.dispose(); },
  };
}
