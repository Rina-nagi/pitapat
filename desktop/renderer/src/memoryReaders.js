import { memoryError, memoryOffline } from './memoryEntryPresentation.js';
import { memoryImportError } from './memoryImportPresentation.js';
import { createDeviceReadSelection } from './deviceReadSelection.js';
import { workspaceMemory } from './memoryAddress.js';
import { readAttachmentLimits } from './attachmentLimits.js';

const loading = { loading: true, error: '' };
export const initialRecall = { ...loading, rounds: null };
export const initialImportPrompt = { ...loading, text: '' };
export const initialImportLimit = { ...loading, bytes: null };

function createMemoryReader({ client, workspaceId, connected, request, field, empty, decode, formatError }) {
  const store = createDeviceReadSelection(client, {
    initial: connected ? loading : { loading: false, error: memoryOffline },
    project: ({ data, loading, error }) => ({ [field]: loading || error ? empty : data, loading, error }),
  });
  store.select(workspaceId);
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, dispose: store.dispose,
    read(options) {
      if (!connected) return;
      return store.run(field, async ({ signal, readStep, publish, commit }) => {
        publish(loading);
        const response = await readStep(() => request(signal, options));
        commit(decode(response), { loading: false });
      }, { replace: true, failure: error => ({ loading: false, error: formatError(error) }) });
    },
  };
}

export function createMemoryRecallReader(client, workspaceId, connected) {
  return createMemoryReader({ client, workspaceId, connected, field: 'rounds', empty: null,
    request: signal => client.api(`${workspaceMemory(workspaceId)}/recall-log?limit=50`, { cache: 'no-store', signal }),
    decode: ({ rounds }) => [...rounds].sort((a, b) => new Date(b.at) - new Date(a.at)), formatError: memoryError });
}

export function createMemoryImportLimitReader(client, workspaceId, connected) {
  return createMemoryReader({ client, workspaceId, connected, request: (_signal, options) => readAttachmentLimits(client, options), field: 'bytes', empty: null,
    decode: response => {
      if (!Number.isSafeInteger(response?.requestBytes) || response.requestBytes <= 0) throw Error('invalid_limit');
      return response.requestBytes;
    }, formatError: () => '文件大小限制读不到，请重试。' });
}

export function createMemoryImportPromptReader(client, workspaceId, connected) {
  return createMemoryReader({ client, workspaceId, connected, field: 'text', empty: '',
    request: signal => client.api('/api/memory/import-prompt', { cache: 'no-store', signal }), decode: response => response.prompt, formatError: memoryImportError });
}
