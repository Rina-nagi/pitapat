import { createRetainedSelection } from './retainedSelection.js';

export function createMeetingReader(scope, request, { canRead, loading, accept, fail }) {
  const store = createRetainedSelection({ revision: () => scope, initial: { reply: null }, cacheLimit: 0,
    project: ({ readingSelection, reply }) => ({ reading: readingSelection !== null, reply }),
  });
  store.select(scope);
  let shown = store.snapshot(), running, dirty = false;
  store.subscribe(next => {
    const previous = shown; shown = next;
    if (next.reading !== previous.reading) loading(next.reading);
    if (next.reply && next.reply !== previous.reply) {
      if (next.reply.error) fail(next.reply.error); else accept(next.reply.data);
    }
  });
  return {
    refresh() {
      if (!canRead()) return Promise.resolve();
      dirty = true;
      return running ??= Promise.resolve().then(async () => {
        while (dirty && canRead()) {
          dirty = false;
          await store.run('meeting', async ({ readStep, commit }) => {
            const data = await readStep(request);
            commit(data, { reply: { data } });
          }, { onError(error, { publish }) { publish({ reply: { error } }); } });
        }
      }).finally(() => { running = null; });
    },
    invalidate() { store.select(scope, { reset: true, patch: { reply: null } }); },
    dispose() { dirty = false; store.dispose(); },
  };
}
