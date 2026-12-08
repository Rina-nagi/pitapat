import { createRetainedSelection } from './retainedSelection.js';

const fields = { todo: 'items', 'background-tasks': 'tasks', rounds: 'rounds' };

async function readRoundPages(client, id, rows, readStep, signal) {
  const held = new Set(rows.map(row => row.id));
  let from = rows[0]?.id;
  if (!Number.isSafeInteger(from) || from < 1) return { rounds: [] };
  const newest = rows.reduce((latest, row) => Math.max(latest, row.id), 0);
  const rounds = [];
  while (from !== null && from <= newest) {
    const data = await readStep(() => client.api(`/api/agent/${encodeURIComponent(id)}/rounds?from=${from}&limit=200`, { cache: 'no-store', signal }));
    if (!Array.isArray(data.rounds)) throw Error('Invalid rounds response');
    if (data.reason) return { rounds: [] };
    rounds.push(...data.rounds.filter(round => held.has(round.messageId)));
    if (data.next !== null && (!Number.isSafeInteger(data.next) || data.next <= from)) throw Error('Invalid rounds cursor');
    from = data.next;
  }
  return { rounds };
}

export function createCrewRoomReaders(client, available, receive, fail) {
  const readers = new Map();
  const key = (kind, id) => client.key(kind, id);
  function reader(kind, id) {
    const name = key(kind, id);
    if (readers.has(name)) return readers.get(name);
    const store = createRetainedSelection({ revision: () => client.revision(), cacheLimit: 0,
      initial: { result: null }, project: ({ selection, result }) => ({ selection, result }) });
    let delivered = null;
    store.subscribe(({ result }) => {
      if (!result || delivered === result) return;
      delivered = result;
      if (result.failed) fail(kind, id); else receive(kind, id, result.data);
    });
    readers.set(name, store);
    return store;
  }
  function invalidate(kind, id) {
    const store = reader(kind, id);
    store.select({ id });
    return store;
  }
  return {
    invalidate,
    invalidateRounds(id) { invalidate('rounds', id); invalidate('round-check', id); },
    revision: (kind, id) => readers.get(key(kind, id))?.snapshot().selection,
    async checkRound(id, messageId) {
      const store = invalidate('round-check', id), selection = store.snapshot().selection;
      let round = null;
      await store.run('round-check', async ({ readStep, signal }) => {
        const data = await readStep(() => client.api(`/api/agent/${encodeURIComponent(id)}/rounds?messageId=${messageId}`, { cache: 'no-store', signal }));
        round = data.round;
      }, { onError: error => fail('round-check', id, error) });
      return store.snapshot().selection === selection ? round : null;
    },
    read(kind, id, rows) {
      const store = invalidate(kind, id);
      const route = `/api/agent/${encodeURIComponent(id)}/${kind}`;
      return store.run(kind, async ({ readStep, commit, signal }) => {
        const data = kind === 'rounds' ? await readRoundPages(client, id, rows, readStep, signal)
          : await readStep(() => client.api(route));
        if (!Array.isArray(data[fields[kind]])) throw Error(`Invalid ${kind} response`);
        if (kind === 'todo' || available()) commit(data, { result: { data } });
      }, { onError: (_, { publish }) => { if (kind !== 'background-tasks' || available()) publish({ result: { failed: true } }); } });
    },
    reset() { readers.forEach(store => store.select(null)); },
    remove(id) { for (const kind of [...Object.keys(fields), 'round-check']) { const name = key(kind, id); readers.get(name)?.dispose(); readers.delete(name); } },
    dispose() { readers.forEach(store => store.dispose()); readers.clear(); },
  };
}

export function createAttachmentPolicyReader(client, request) {
  const store = createRetainedSelection({ revision: () => client, cacheLimit: 0, project: state => state.data });
  store.select(client);
  return {
    subscribe: store.subscribe, dispose: store.dispose,
    read: () => store.run('attachment-policy', async ({ readStep, commit }) => {
      commit({ client, limits: await readStep(() => request(client)) });
    }),
  };
}
