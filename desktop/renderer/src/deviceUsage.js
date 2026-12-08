import { providerNames } from './LoginFlow.js';
import { createRetainedSelection } from './retainedSelection.js';

export const yuanPerDollar = 7.2;
export const callerNames = Object.freeze({ dm: '私聊', 'dm:telegram': 'TG 私聊', group: '群', 'group:bridge': '群', 'order:wake': '工单', 'order:nudge': '工单', meeting: '会议', heartbeat: '心跳', 'heartbeat:bridge': '心跳', 'wake:bridge': '拍醒', wash: '洗脸', 'self-wake': '自己醒来', watch: '盯梢', compaction: '压缩' });
export const tokenFields = Object.freeze({ input: '输入', cacheWrite: '写进缓存', cacheRead: '从缓存读', output: '输出' });
export const usageUpgrade = '这台的后台还不会记「花了多少」。先把那台的后台升一下。';
export const providerName = id => Object.hasOwn(providerNames, id) ? providerNames[id] : id;
export const money = usd => Number.isFinite(usd) ? `¥${(usd * yuanPerDollar).toFixed(2)}` : '—';
export const count = value => (value || 0).toLocaleString('zh-CN');
export function hitRate(row) {
  const total = (row.input || 0) + (row.cacheWrite || 0) + (row.cacheRead || 0);
  return total ? `${((row.cacheRead || 0) / total * 100).toFixed(1)}%` : '—';
}
export function usageTotal(groups) {
  return groups.reduce((sum, row) => {
    for (const key of ['calls', ...Object.keys(tokenFields), 'reasoning', 'withoutListPrice']) sum[key] += row[key] || 0;
    sum.listPriceUsd += row.listPriceUsd || 0;
    return sum;
  }, { calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0, withoutListPrice: 0, listPriceUsd: 0 });
}
export function usageRange(period, now = Date.now()) {
  const start = new Date(now);
  if (period === 'today') start.setHours(0, 0, 0, 0);
  else start.setTime(now - 7 * 24 * 60 * 60 * 1000);
  return { from: start.toISOString(), to: new Date(now).toISOString() };
}

export const usageSelection = ({ period, billing, by, detail }) => JSON.stringify([period, billing, by, detail]);

export function createUsageReader(client, { now = Date.now, schedule = setTimeout, cancel = clearTimeout } = {}) {
  let view = { active: false, supported: null, revision: null, period: 'today', billing: 'subscription', by: 'agent', detail: false };
  let timer;
  const store = createRetainedSelection({
    revision: () => client.revision(), initial: { gate: null, error: '' },
    project: state => ({ ...state, loading: state.readKind === 'summary', more: state.readKind === 'more' }),
  });
  const enabled = () => view.active && view.supported === true;
  const query = (route, values, signal) => client.api(`${route}?${new URLSearchParams(values)}`, { cache: 'no-store', signal });
  const rowPage = (range, cursor, signal) => query('/api/usage/rows', { ...range, billing: 'metered', limit: 50, ...(cursor == null ? {} : { cursor }) }, signal);
  const onSettled = () => { if (enabled() && store.snapshot().gate !== 'legacy') timer = schedule(read, 60000); };
  const onError = (_, { publish }) => publish({ error: '这一次没读出来' });
  function read() {
    const state = store.snapshot(), { period, billing, by, detail } = view;
    if (!enabled() || state.gate === 'legacy') return;
    return store.run('summary', async ({ signal, readStep, publish, commit }) => {
      cancel(timer); publish({ error: '' });
      if (state.gate !== 'available') {
        try { await readStep(() => client.api('/api/usage/rows?limit=1', { cache: 'no-store', signal })); }
        catch (error) {
          if (error.status === 404) { publish({ gate: 'legacy' }); return; }
          throw error;
        }
        publish({ gate: 'available' });
      }
      const range = usageRange(period, now());
      const [summary, unknown] = await readStep(() => Promise.all([
        query('/api/usage', { ...range, by, billing }, signal),
        query('/api/usage', { ...range, by: 'agent', billing: 'unknown' }, signal),
      ]));
      const data = { range, groups: summary.groups, total: usageTotal(summary.groups), unknown: usageTotal(unknown.groups).calls, rows: [], nextCursor: null, pages: 0 };
      if (detail) {
        const pages = (state.dataSelection === state.selection && state.data?.pages) || 1;
        for (let page = 0; page < pages; page++) {
          const result = await readStep(() => rowPage(range, data.nextCursor, signal));
          data.rows.push(...result.rows); data.nextCursor = result.nextCursor; data.pages++;
          if (data.nextCursor == null) break;
        }
      }
      commit(data);
    }, { onError, onSettled });
  }
  function more() {
    const state = store.snapshot(), previous = state.data;
    if (!enabled() || !view.detail || state.gate !== 'available' || state.dataSelection !== state.selection || previous?.nextCursor == null) return;
    return store.run('more', async ({ signal, readStep, publish, commit }) => {
      cancel(timer); publish({ error: '' });
      const result = await readStep(() => rowPage(previous.range, previous.nextCursor, signal));
      commit({ ...previous, rows: [...previous.rows, ...result.rows], nextCursor: result.nextCursor, pages: previous.pages + 1 });
    }, { onError, onSettled });
  }
  return {
    snapshot: store.snapshot, subscribe: store.subscribe,
    setView(next) {
      const updated = { ...view, ...next };
      if (Object.keys(updated).every(field => Object.is(view[field], updated[field]))) return;
      const reset = updated.revision !== view.revision || updated.supported !== view.supported;
      cancel(timer); view = updated;
      store.select(usageSelection(view), { reset, patch: { connectionRevision: view.revision, ...(reset ? { gate: view.supported === false ? 'legacy' : null } : {}), error: '' } });
      void read();
    },
    read, more,
    dispose() { cancel(timer); store.dispose(); },
  };
}
