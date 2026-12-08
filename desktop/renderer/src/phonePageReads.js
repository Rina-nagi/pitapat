import { createRetainedSelection } from './retainedSelection.js';

function phoneRead(serial, accept) {
  const store = createRetainedSelection({ revision: () => 0, initial: {}, serial, project: state => state.data });
  let previous;
  store.subscribe(result => {
    if (result === previous) return;
    previous = result;
    if (result) accept(result);
  });
  return {
    select: key => store.select(key, { reset: true }),
    dispose: store.dispose,
    read(kind, request, replace = false) {
      return store.run(kind, async ({ signal, readStep, commit }) => {
        const value = await readStep(() => request(signal));
        commit({ value });
      }, { replace, onError: (_, { commit }) => commit({ failed: true }) });
    },
  };
}

export function createPhonePageReads(client, { acceptServe, acceptPhones, acceptCode, parseDoor }) {
  const serve = phoneRead(true, acceptServe), phones = phoneRead(false, acceptPhones), code = phoneRead(false, acceptCode);
  const endpoint = (route, signal) => client.api(route, { cache: 'no-store', signal });
  const readDoor = async () => parseDoor(await (client.device().kind !== 'local' ? client.bridge.getPhoneDoor() : client.bridge.getPhoneServeStatus()));
  const readPhones = async signal => {
    const data = await endpoint('/api/phone/phones', signal);
    if (!Array.isArray(data?.phones)) throw new Error();
    return data.phones;
  };
  const readCode = async signal => {
    const data = await endpoint('/api/phone/codes/current', signal);
    if (!['none', 'live', 'used', 'expired'].includes(data?.state)) throw new Error();
    return data;
  };
  serve.select(client);
  phones.select(client);
  return {
    resetServe: () => serve.select(client), resetPhones: () => phones.select(client), selectCode: code.select,
    readServe: () => serve.read('serve', readDoor), readPhones: replace => phones.read('phones', readPhones, replace), readCode: () => code.read('code', readCode),
    dispose() { serve.dispose(); phones.dispose(); code.dispose(); },
  };
}
