import { createRetainedSelection } from './retainedSelection.js';

function watchResult(store, accept) {
  let previous;
  store.subscribe(result => {
    if (result === previous) return;
    previous = result;
    if (result) accept(result);
  });
}

export function createPhoneOfferReads(client, { acceptHub, acceptHome, parseDoor }) {
  const options = { revision: () => 0, initial: {}, project: state => state.data };
  const hub = createRetainedSelection(options), home = createRetainedSelection(options);
  watchResult(hub, acceptHub);
  watchResult(home, acceptHome);
  const resetHub = () => hub.select(client, { reset: true });
  resetHub();
  return {
    resetHub, selectHome: target => home.select(target, { reset: true }),
    readHub() {
      return hub.run('hub', async ({ readStep, commit }) => {
        const reply = await readStep(() => client.bridge.getHub());
        if (!reply?.ok) throw new Error();
        commit({ value: reply.value });
      }, { replace: true, onError: (_, { commit }) => commit({ failed: true }) });
    },
    readHome(target) {
      return home.run('home', async ({ signal, readStep, commit }) => {
        const [door, data] = await Promise.all([
          readStep(() => target.device().kind === 'local' ? target.bridge.getPhoneServeStatus() : target.bridge.getPhoneDoor()),
          readStep(() => target.api('/api/phone/phones', { cache: 'no-store', signal })),
        ]);
        if (!Array.isArray(data?.phones)) throw new Error();
        commit({ homePhones: data.phones, homeServe: parseDoor(target, door) });
      }, { onError: (_, { commit }) => commit({ failed: true }) });
    },
    dispose() { hub.dispose(); home.dispose(); },
  };
}
