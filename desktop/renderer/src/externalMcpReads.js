import { createRetainedSelection } from './retainedSelection.js';

const LIST = 'external-mcp';
const readFailure = error => error === 'external_mcp_file_unsafe' ? '读取失败：MCP 清单文件读不了。' : typeof error?.status === 'number' ? '读取失败，请重试。' : '读取失败：连不上后台。';
const project = ({ data, error, after, imported }) => ({ entries: data, error, after, imported, loading: !data && !error });
const initial = { error: '', after: {}, imported: null };

export const blankExternalMcpView = project({ ...initial, data: null });

function afterPending(previous, entries, after) {
  const states = new Map((previous || []).map(entry => [entry.id, entry.status?.state]));
  const next = { ...after };
  for (const entry of entries) {
    const state = entry.status?.state;
    if (state === 'auth_pending') delete next[entry.id];
    else if (states.get(entry.id) === 'auth_pending') next[entry.id] = state === 'connected' ? 'authorized' : 'retry';
  }
  return next;
}

export function createExternalMcpReader(client, { noticeImport = false } = {}) {
  const store = createRetainedSelection({ revision: () => client, initial, cacheLimit: 0, project });
  store.select(LIST);
  const settled = entries => {
    const { entries: previous, after } = store.snapshot();
    return { error: '', after: afterPending(previous, entries, after) };
  };
  const noticeOnce = count => {
    if (!noticeImport || !Number.isInteger(count) || count <= 0 || store.snapshot().imported) return;
    store.update({ imported: count });
    client.api('/api/mcp/external/import-notice/seen', { method: 'POST', body: {} }).catch(() => {});
  };
  const load = replace => store.run('list', async ({ readStep, commit }) => {
    const reply = await readStep(() => client.api('/api/mcp/external'));
    if (reply.error) throw reply.error;
    commit(reply.entries, settled(reply.entries));
    noticeOnce(reply.imported?.count);
  }, { replace, onError: (error, { publish }) => publish({ error: readFailure(error) }) });
  const replace = entries => {
    store.select(LIST);
    store.update({ data: entries, dataSelection: LIST, ...settled(entries) });
  };
  return {
    subscribe: store.subscribe, snapshot: store.snapshot, dispose: store.dispose, replace,
    read: () => load(true),
    poll: () => load(false),
    retry: () => { store.update({ error: '' }); return load(true); },
    forget: id => { const after = { ...store.snapshot().after }; delete after[id]; store.update({ after }); },
  };
}
