import { createDeviceReadSelection } from './deviceReadSelection.js';
import { docsError, readDocs } from './workspaceDocs.js';

export function createWorkspaceDocsReader(client, workspaceId) {
  const empty = { snapshot: null, error: '' };
  const store = createDeviceReadSelection(client, { initial: empty, project: ({ snapshot, error }) => ({ snapshot, error }) });
  store.select(workspaceId);
  return {
    subscribe: store.subscribe, dispose: store.dispose,
    refresh(clear = false) {
      return store.run('docs', async ({ readStep, publish, commit }) => {
        if (clear) publish(empty);
        const snapshot = await readStep(() => readDocs(client, workspaceId));
        commit(snapshot, { snapshot, error: '' });
      }, { replace: true, failure: error => ({ snapshot: null, error: docsError(error) }) });
    },
  };
}
