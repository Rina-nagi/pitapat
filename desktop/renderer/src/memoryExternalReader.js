import { externalError } from './memoryExternalApi.js';
import { createDeviceReadSelection } from './deviceReadSelection.js';

export const initialExternalSummary = { summary: null, error: '', startError: '', loading: true };

export function createExternalSummaryReader(client, route) {
  const store = createDeviceReadSelection(client, { initial: initialExternalSummary, project: ({ summary, error, startError, loading }) => ({ summary, error, startError, loading }) });
  store.select(route, { reset: true });
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, dispose: store.dispose,
    clearErrors() { store.update({ error: '', startError: '' }); },
    acceptStart(summary) { store.update({ ...initialExternalSummary, summary, loading: false }); },
    read(startError = '') {
      return store.run('summary', async ({ signal, readStep, publish, commit }) => {
        publish({ error: '', startError, loading: true });
        const summary = await readStep(() => client.api(route, { cache: 'no-store', signal }));
        commit(summary, { summary, loading: false });
      }, { failure: error => ({ error: externalError(error), loading: false }) });
    },
  };
}

export function createExternalDetailReader(client, route, section, summary) {
  const endpoint = section === 'entries' ? 'entries' : 'recall-log?limit=50';
  const store = createDeviceReadSelection(client, { initial: { detail: null }, project: state => state.detail });
  store.select(`${route}/${endpoint}`, { reset: true });
  return {
    subscribe: store.subscribe, dispose: store.dispose,
    read() {
      return store.run('detail', async ({ signal, readStep, commit }) => {
        const value = await readStep(() => client.api(`${route}/${endpoint}`, { cache: 'no-store', signal }));
        commit(value, { detail: { summary, section, value } });
      }, { failure: error => ({ detail: { summary, section, error: externalError(error) } }) });
    },
  };
}

export function createExternalEntriesSource(client, route) {
  const skippedOf = new Map();
  return {
    read(cursor, signal) {
      const query = cursor == null ? '' : `?cursor=${encodeURIComponent(cursor)}`;
      return client.api(`${route}/entries${query}`, { cache: 'no-store', signal }).then((page) => {
        skippedOf.set(cursor ?? '', page.skipped ?? 0);
        let skipped = 0;
        for (const value of skippedOf.values()) skipped += value;
        return { ...page, skipped };
      });
    },
  };
}

export const initialExternalPrompt = { text: '', loading: true, error: '' };
export function createExternalPromptReader(client, route, kind) {
  const target = `${route}/prompt?kind=${kind}`;
  const store = createDeviceReadSelection(client, { initial: initialExternalPrompt, project: ({ data, loading, error }) => ({ text: data ?? '', loading, error }) });
  store.select(target, { reset: true });
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, dispose: store.dispose,
    read() {
      return store.run('prompt', async ({ signal, readStep, commit }) => {
        const { prompt } = await readStep(() => client.api(target, { cache: 'no-store', signal }));
        commit(prompt, { loading: false });
      }, { failure: error => ({ error: externalError(error), loading: false }) });
    },
  };
}
