import { createRetainedSelection } from './retainedSelection.js';
import { loginCopy } from './login-text.js';

export function createLoginOpeningReader(flow) {
  const store = createRetainedSelection({
    revision: () => JSON.stringify([flow.disposed, flow.client.revision(), flow.state.workspaceId]),
    initial: { view: null }, project: state => state.view,
  });
  const sides = createRetainedSelection({
    revision: () => JSON.stringify([flow.disposed, flow.client.revision(), flow.state.workspaceId]),
    initial: { view: null }, project: state => state.view,
  });
  function reset() { store.select(null, { reset: true, patch: { view: null } }); sides.select(null, { reset: true, patch: { view: null } }); }
  function existing(workspaceId, topic) {
    sides.select(topic, { reset: true, patch: { view: { openingExisting: { topic, status: 'loading' } } } });
    return sides.run('existing', async ({ signal, readStep, commit }) => {
      const { sides: rows } = await readStep(() => flow.client.api(`/api/side-windows?thread=${encodeURIComponent(topic)}`, { cache: 'no-store', signal }));
      const mine = rows.filter(row => row.workspace === workspaceId && row.side?.parentThread === topic);
      const side = mine.find(row => row.side.collected !== true) || mine[0];
      commit({ side }, { view: { openingExisting: { topic, status: 'ready', side: side ? { id: side.id, collected: side.side.collected === true } : null } } });
    }, { onError: (error, { publish }) => publish({ view: { openingStatus: 'failed', openingError: loginCopy.openingFailed, openingExisting: null } }) });
  }
  function read(workspaceId) {
    store.select(workspaceId, { reset: true, patch: { view: { openingStatus: 'loading' } } });
    return store.run('opening', async ({ signal, readStep, publish, commit }) => {
      const api = route => readStep(() => flow.client.api(route, { cache: 'no-store', signal }));
      let response;
      try { response = await api('/api/window-open-options'); }
      catch (error) {
        if (error?.status !== 404) throw error;
        publish({ view: { openingStatus: 'legacy' } }); return;
      }
      const options = response.workspaces.find(item => item.workspace === workspaceId);
      if (!options) throw Error(loginCopy.openingMissing);
      if (!options.canOpen) { publish({ view: { openingStatus: 'legacy' } }); return; }
      let projects, writable = true;
      try { projects = await api('/api/projects?archived=all'); }
      catch (error) {
        if (error?.status !== 409) throw error;
        writable = false; projects = await api('/api/projects');
      }
      projects = projects.filter(project => !project.archived);
      commit({ options, projects }, { view: { openingStatus: 'ready', openingOptions: options, openingProjects: projects, openingProjectWritable: writable,
        windowKind: options.canOpen.main.ok ? 'main' : 'side', topicProject: projects.some(project => project.id === options.recentProject) ? options.recentProject : '' } });
    }, { onError: (error, { publish }) => publish({ view: { openingStatus: 'failed', openingError: error?.message === loginCopy.openingMissing ? error.message : loginCopy.openingFailed } }) });
  }
  const follow = (source, listener) => {
    let previous;
    return source.subscribe(view => { if (view === previous) return; previous = view; if (view) listener(view); });
  };
  return {
    subscribe(listener) {
      const stops = [follow(store, listener), follow(sides, listener)];
      return () => stops.forEach(stop => stop());
    },
    reset, read, existing,
  };
}
