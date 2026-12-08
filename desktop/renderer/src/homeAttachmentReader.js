import { createDeviceReadSelection } from './deviceReadSelection.js';

async function imageBlob(blob) {
  const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const begins = signature => signature.every((value, index) => bytes[index] === value);
  let type;
  if (begins([137, 80, 78, 71, 13, 10, 26, 10])) type = 'image/png';
  else if (begins([255, 216, 255])) type = 'image/jpeg';
  else if (begins([71, 73, 70, 56]) && [55, 57].includes(bytes[4]) && bytes[5] === 97) type = 'image/gif';
  else if (begins([82, 73, 70, 70]) && [87, 69, 66, 80].every((value, index) => bytes[index + 8] === value)) type = 'image/webp';
  return type ? blob.slice(0, blob.size, type) : null;
}

export function createHomeAttachmentReader(client, path) {
  const store = createDeviceReadSelection(client, { initial: { result: null }, project: state => state.result });
  store.select(path);
  let url;
  return {
    subscribe: store.subscribe,
    open() {
      if (url) return;
      return store.run('attachment', async ({ signal, readStep, publish, commit }) => {
        publish({ result: { loading: true } });
        const blob = await readStep(() => client.readHomeAttachment(path, { signal }));
        const image = await readStep(() => imageBlob(blob));
        if (!image) { publish({ result: { unsupported: true } }); return; }
        url = URL.createObjectURL(image);
        commit(url, { result: { url } });
      }, { failure: error => ({ result: { error: error.name === 'AbortError' ? '附件没取到，请再试一次' : error.message || '附件没取到，请再试一次' } }) });
    },
    unsupported() { store.update({ result: { unsupported: true } }); },
    dispose() { store.dispose(); if (url) URL.revokeObjectURL(url); },
  };
}
