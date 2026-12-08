import { createRetainedSelection } from './retainedSelection.js';

const labels = Object.freeze({ 'Total balance': '总余额', 'Granted balance': '赠送', 'Topped-up balance': '充值', 'API calls': 'API 可用性' });
const kinds = Object.freeze({ total: '总余额', granted: '赠送', 'topped-up': '充值' });
export const balanceUnreadable = '这次读不到余额，请再查一次。';
export const balanceUpgrade = '这台的后台还不会查余额，先把那台的后台升一下。';
export function balanceMetric(metric) {
  const kind = metric.id.match(/(?:^|-)(total|granted|topped-up)$/)?.[1];
  const label = kind ? kinds[kind] : Object.hasOwn(labels, metric.label) ? labels[metric.label] : metric.label;
  const numeric = typeof metric.value === 'number' || (typeof metric.value === 'string' && metric.value.trim() !== '' && Number.isFinite(Number(metric.value)));
  const unit = metric.unit === 'currency' ? metric.currency || '' : metric.unit === 'usd' ? 'USD' : metric.unit === 'percent' ? '%' : metric.unit === 'count' ? '个' : '';
  return { label, value: String(metric.value), unit, amount: numeric && ['currency', 'usd'].includes(metric.unit) && !['赠送', '充值'].includes(label) };
}
export function balanceStatus(row) {
  if (row.status === 'found') return '查到了';
  if (row.status === 'subscription') return '订阅登录，没去查询余额；额度仍看原有的额度格子。';
  if (row.status === 'not-configured') return '这台设备还没配这一家，不会借用别台的登录。';
  if (row.status === 'unsupported') return '查询组件还不能读这家的余额，不影响原来的 API 调用。';
  if (row.previous) return '这次没查到余额';
  if (row.reason === 'pi-usage-unavailable') return '余额未知 · 这台缺查询组件';
  if (row.reason === 'billing-unknown') return '还分不清这家是订阅还是 API，暂未查余额。';
  if (['service-missing', 'probe-failed', 'query-failed', 'timeout', 'protocol-error'].includes(row.reason)) return '这次连不上这家，余额未知。';
  return '这次取不到，余额未知。';
}
export function createBalanceReader(client) {
  let view = { client, revision: null, active: false, visible: false };
  const store = createRetainedSelection({
    revision: () => view.client.revision(), initial: { client, revision: null, error: '', failedProviders: null },
    project: state => ({ ...state, providers: state.failedProviders ?? state.data ?? [], loading: state.readingSelection !== null, refreshing: state.readKind === 'fresh' }),
  });
  function read(fresh) {
    const { data, refreshing } = store.snapshot(), { client: target, active, visible } = view;
    if (!active || !visible || (fresh && refreshing)) return;
    const providers = data ?? [];
    const previous = new Map(providers.map(row => [row.providerId, row.status === 'found' ? row : row.previous]));
    const withPrevious = rows => rows.map(row => row.status === 'unavailable' && previous.get(row.providerId) ? { ...row, previous: previous.get(row.providerId) } : row);
    return store.run(fresh ? 'fresh' : 'entry', async ({ signal, publish, commit }) => {
      publish({ error: '' });
      const result = await target.api(`/api/usage/balances${fresh ? '?fresh=1' : ''}`, { cache: 'no-store', signal });
      if (!Array.isArray(result.providers) || !result.providers.length) throw new Error(balanceUnreadable);
      commit(withPrevious(result.providers), { failedProviders: null });
    }, { replace: fresh, onError: (error, { publish }) => publish({
      error: error.status === 404 ? balanceUpgrade : balanceUnreadable,
      failedProviders: withPrevious(providers.map(row => row.status === 'found' || row.previous ? { ...row, status: 'unavailable', reason: 'query-failed' } : row)),
    }) });
  }
  return {
    snapshot: store.snapshot, subscribe: store.subscribe,
    setView(next) {
      if (Object.keys(next).every(field => Object.is(view[field], next[field]))) return;
      const reset = next.client !== view.client || next.revision !== view.revision || !next.visible;
      view = next;
      store.select('api', { reset, patch: { client: view.client, revision: view.revision, ...(reset ? { error: '', failedProviders: null } : {}) } });
      void read(false);
    },
    refresh: () => read(true),
    dispose: store.dispose,
  };
}
