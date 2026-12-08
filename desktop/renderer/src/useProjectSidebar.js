import { useEffect, useRef, useState } from 'react';
import { createProjectSidebarStore, emptyProjectSidebar } from './projectSidebarStore.js';

export default function useProjectSidebar(client, enabled) {
  const [view, setView] = useState(null), [refresh, setRefresh] = useState(0);
  const owner = useRef(null), waitingBranches = useRef(new Set());
  const revision = client.revision();
  useEffect(() => {
    const store = createProjectSidebarStore(client);
    owner.current = { client, revision: null, store };
    setView({ client, data: store.snapshot() });
    store.subscribe(data => setView({ client, data }));
    return () => { store.dispose(); owner.current = null; waitingBranches.current.clear(); };
  }, [client]);
  useEffect(() => {
    if (!enabled) { waitingBranches.current.clear(); return; }
    const scope = owner.current, { store } = scope;
    scope.revision = revision;
    store.load();
    for (const name of waitingBranches.current) store.loadBranches(name);
    waitingBranches.current.clear();
    const timer = setInterval(store.load, 10000);
    return () => { clearInterval(timer); scope.revision = null; store.stopReading(); };
  }, [client, enabled, revision, refresh]);
  const current = () => owner.current?.client === client && owner.current.revision === revision ? owner.current.store : null;
  return { ...(view?.client === client ? view.data : emptyProjectSidebar),
    created: project => { if (owner.current?.client === client) owner.current.store.created(project); },
    loadBranches(name) {
      if (!enabled) return;
      const store = current();
      if (store) store.loadBranches(name); else waitingBranches.current.add(name);
    },
    retry() { current()?.retry(); setRefresh(value => value + 1); },
    moreThreads() { current()?.moreThreads(); },
    moreBranches(name) { current()?.moreBranches(name); },
  };
}
