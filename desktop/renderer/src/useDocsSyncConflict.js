import { useCallback, useEffect, useRef, useState } from 'react';
import { createRetainedSelection } from './retainedSelection.js';

const EMPTY_STATUS = { lastSyncedAt: null, conflicts: [], issues: [], total: 0, truncated: false };

function normalizeStatus(status) {
  if (!status || typeof status !== 'object') return EMPTY_STATUS;
  return {
    ...EMPTY_STATUS,
    ...status,
    conflicts: Array.isArray(status.conflicts) ? status.conflicts : [],
    issues: Array.isArray(status.issues) ? status.issues : [],
  };
}

function readDocsSync(store, client, workspaceId) {
  return store.run('docs-sync', async ({ signal, readStep, commit }) => {
    const status = await readStep(() => client.api(`/api/workspaces/${encodeURIComponent(workspaceId)}/docs-sync`, { cache: 'no-store', signal }));
    const next = normalizeStatus(status);
    commit(next, { status: next, error: '' });
  }, {
    replace: true,
    onError: (error, { publish }) => publish({ error: error?.status === 404 ? '' : (error?.message || '读不到说明书同步状态。') }),
  });
}

export function useDocsSyncStatus(client, workspaceId, enabled = true) {
  const [view, setView] = useState({ status: EMPTY_STATUS, loading: false, error: '' });
  const storeRef = useRef(null);

  useEffect(() => {
    if (!enabled || !client?.api || !workspaceId) {
      storeRef.current = null;
      setView({ status: EMPTY_STATUS, loading: false, error: '' });
      return;
    }
    const store = createRetainedSelection({
      revision: () => client.revision?.() ?? 0,
      initial: { status: EMPTY_STATUS, error: '' },
      cacheLimit: 0,
      project: state => ({ status: state.status || EMPTY_STATUS, loading: state.readingSelection !== null, error: state.error || '' }),
    });
    storeRef.current = store;
    const unsubscribe = store.subscribe(setView);
    store.select(workspaceId, { reset: true });
    void readDocsSync(store, client, workspaceId);
    return () => {
      unsubscribe();
      storeRef.current = null;
      store.dispose();
    };
  }, [client, workspaceId, enabled]);

  const refresh = useCallback(() => {
    if (!storeRef.current || !client?.api || !workspaceId) return;
    return readDocsSync(storeRef.current, client, workspaceId);
  }, [client, workspaceId]);

  return {
    ...view,
    conflicts: view.status.conflicts,
    issues: view.status.issues,
    hasConflict: view.status.conflicts.length > 0,
    refresh,
  };
}

export default function useDocsSyncConflict(client, workspaceId) {
  return useDocsSyncStatus(client, workspaceId, true).hasConflict;
}
