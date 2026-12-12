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

function createRoundsReader(client, available, store, id) {
  let pending = null, history = null;
  const run = () => {
    if (history || !pending) return;
    return store.run('rounds', async ({ readStep, commit, signal }) => {
      const rows = pending; pending = null;
      const data = await readRoundPages(client, id, rows, readStep, signal);
      if (!pending && available()) commit(data, { result: { data } });
    }, {
      onError: (_, { publish }) => { if (!pending && available()) publish({ result: { failed: true } }); },
      onSettled: run,
    });
  };
  return {
    read(rows) {
      pending = rows;
      if (!store.snapshot().selection) store.select({ id });
      if (store.snapshot().readingSelection === null) return run();
    },
    waitForHistory(settled) {
      history = settled;
      settled.then(() => {
        if (history !== settled) return;
        history = null;
        if (store.snapshot().readingSelection === null) run();
      });
    },
    invalidate(selection) { pending = null; history = null; store.select(selection); },
  };
}

export function createCrewRoomReaders(client, available, receive, fail) {
  const readers = new Map();
  const key = (kind, id) => client.key(kind, id);
  function reader(kind, id) {
    const name = key(kind, id);
    if (readers.has(name)) return readers.get(name);
    const store = createRetainedSelection({ revision: () => client.revision(), cacheLimit: 0, serial: kind === 'rounds',
      initial: { result: null }, project: ({ selection, readingSelection, result }) => ({ selection, readingSelection, result }) });
    let delivered = null;
    store.subscribe(({ result }) => {
      if (!result || delivered === result) return;
      delivered = result;
      if (result.failed) fail(kind, id); else receive(kind, id, result.data);
    });
    const entry = { store, rounds: kind === 'rounds' ? createRoundsReader(client, available, store, id) : null };
    readers.set(name, entry);
    return entry;
  }
  function invalidate(kind, id) {
    const { store, rounds } = reader(kind, id);
    if (rounds) rounds.invalidate({ id }); else store.select({ id });
    return store;
  }
  function invalidateRounds(id) { invalidate('rounds', id); invalidate('round-check', id); }
  return {
    invalidate, invalidateRounds,
    waitForHistory(id, settled) { reader('rounds', id).rounds.waitForHistory(settled); },
    resetRounds(id) { invalidateRounds(id); receive('rounds', id, { rounds: [] }); },
    revision: (kind, id) => readers.get(key(kind, id))?.store.snapshot().selection,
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
      if (kind === 'rounds') return reader(kind, id).rounds.read(rows);
      const store = invalidate(kind, id);
      const route = `/api/agent/${encodeURIComponent(id)}/${kind}`;
      return store.run(kind, async ({ readStep, commit }) => {
        const data = await readStep(() => client.api(route));
        if (!Array.isArray(data[fields[kind]])) throw Error(`Invalid ${kind} response`);
        if (kind === 'todo' || available()) commit(data, { result: { data } });
      }, { onError: (_, { publish }) => { if (kind !== 'background-tasks' || available()) publish({ result: { failed: true } }); } });
    },
    reset() { readers.forEach(({ store, rounds }) => rounds ? rounds.invalidate(null) : store.select(null)); },
    remove(id) { for (const kind of [...Object.keys(fields), 'round-check']) { const name = key(kind, id); readers.get(name)?.store.dispose(); readers.delete(name); } },
    dispose() { readers.forEach(({ store }) => store.dispose()); readers.clear(); },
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
