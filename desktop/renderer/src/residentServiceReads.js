import { createRetainedSelection } from './retainedSelection.js';

export const emptyServiceList = { result: null, checking: false, readError: '' };
const emptyLogs = { openServiceId: null, logResult: null, logLoading: false, logError: '', selectedLog: '' };
export const emptyServiceLogs = emptyLogs;

export function createServiceReaders(client, connected, previous, previousLogs) {
  const revision = () => client.revision?.();
  const list = createRetainedSelection({ revision, initial: { ...previous, checking: false }, cacheLimit: 0,
    project: ({ result, readKind, readError }) => ({ result, checking: readKind !== null && connected, readError }) });
  const logs = createRetainedSelection({ revision, initial: previousLogs, cacheLimit: 0,
    project: ({ openServiceId, logResult, readKind, logError, selectedLog }) => ({ openServiceId, logResult, logLoading: readKind !== null, logError, selectedLog }) });
  list.select(client); logs.select(previousLogs.openServiceId);
  const closeLogs = () => logs.select(null, { reset: true, patch: emptyLogs });
  return {
    list: { snapshot: list.snapshot, subscribe: list.subscribe }, logs: { snapshot: logs.snapshot, subscribe: logs.subscribe },
    async readServices() {
      if (!connected || list.snapshot().checking) return null;
      list.update({ readError: '' });
      let result = null;
      await list.run('services', async ({ readStep, commit }) => {
        const data = await readStep(() => client.api('/api/services', { cache: 'no-store' }));
        const { openServiceId } = logs.snapshot();
        if (openServiceId && !data.services.some(service => service.id === openServiceId)) closeLogs();
        result = data; commit(data, { result: data });
      }, { onError: (_, { publish }) => publish({ readError: '常驻服务状态读不到，请重试。' }) });
      return result;
    },
    toggleLogs(id) {
      const { openServiceId, logLoading } = logs.snapshot();
      if (logLoading) return;
      if (openServiceId === id) { closeLogs(); return; }
      logs.select(id, { reset: true, patch: { ...emptyLogs, openServiceId: id } });
      return logs.run('service-logs', async ({ readStep, commit }) => {
        const data = await readStep(() => client.api(`/api/services/${encodeURIComponent(id)}/logs?lines=200`, { cache: 'no-store' }));
        commit(data, { logResult: data, selectedLog: data.files[0]?.path || '' });
      }, { onError: (_, { publish }) => publish({ logError: '这台的日志读不出来' }) });
    },
    selectLog(selectedLog) { logs.update({ selectedLog }); },
    dispose() { list.dispose(); logs.dispose(); },
  };
}
