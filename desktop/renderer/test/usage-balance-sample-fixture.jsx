import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import DeviceUsage from '../src/DeviceUsage.jsx';
import '../src/device-page.css';

const query = new URLSearchParams(location.search), scene = query.get('scene'), mobile = query.get('platform') === 'mobile';
const capturedAt = Date.now() - 300000;
const total = (currency, value) => ({ id: `${currency.toLowerCase()}-total`, label: 'Total balance', value, unit: 'currency', currency });
const found = (providerId, currency, value) => ({ providerId, status: 'found', capturedAt, metrics: [total(currency, value)] });
const deepseek = { ...found('deepseek', 'CNY', '128.60'), metrics: [total('CNY', '128.60'), { id: 'cny-granted', label: 'Granted balance', value: '8.60', unit: 'currency', currency: 'CNY' }, { id: 'cny-topped-up', label: 'Topped-up balance', value: '120.00', unit: 'currency', currency: 'CNY' }] };
const subscription = { providerId: 'openai-codex', status: 'subscription', reason: 'subscription' };
const notConfigured = { providerId: 'minimax', status: 'not-configured', reason: 'not-configured' };
const unsupported = { providerId: 'openai', status: 'unsupported', reason: 'unsupported' };
const unavailable = { providerId: 'kimi', status: 'unavailable', reason: 'query-failed' };
const ordinary = [deepseek, found('openrouter', 'USD', '10.10'), subscription, { ...subscription, providerId: 'anthropic' }, notConfigured];
const statuses = { found: [deepseek], subscription: [subscription], unsupported: [unsupported], unavailable: [unavailable], 'not-configured': [notConfigured] };
window.sampleRequests = [];
const client = {
  deviceId: scene === 'remote' ? 'remote-fixture' : 'local-fixture', revision: () => 0,
  async api(route) {
    window.sampleRequests.push(route);
    if (route.startsWith('/api/usage/balances')) {
      if (scene === 'loading') return new Promise(() => {});
      if (scene === 'stale' && route.endsWith('fresh=1')) throw Error('fixture transport failure');
      if (scene === 'legacy') throw Object.assign(Error('fixture 404'), { status: 404 });
      if (scene === 'empty') return { providers: [] };
      if (scene === 'remote') return { providers: [{ ...unavailable, reason: 'pi-usage-unavailable' }, { ...unsupported, status: 'unavailable', reason: 'pi-usage-unavailable' }] };
      if (scene === 'many-before' || scene === 'many-after') return { providers: [unsupported, deepseek, unavailable, found('openrouter', 'USD', '10.10'), { ...unsupported, providerId: 'vendor-extra' }, { ...unavailable, providerId: 'billing-mystery', reason: 'billing-unknown' }, subscription, notConfigured] };
      if (scene === 'metrics') return { providers: [{ ...deepseek, metrics: [...deepseek.metrics, total('USD', '7.20'), { id: 'api-availability', label: 'API calls', value: 'available' }, { id: 'quota', label: 'Remaining quota', value: 'lots' }] }] };
      return { providers: statuses[scene] || ordinary };
    }
    if (route.includes('/rows')) return { rows: [], nextCursor: null };
    if (route.includes('billing=unknown')) return { groups: [] };
    const model = route.includes('by=model');
    return { groups: [{ key: model ? 'gpt-5.4' : 'a', providers: ['openai-codex'], calls: 10, input: 10000, cacheWrite: 10000, cacheRead: 80000, output: 20000, thinking: 0, listPriceUsd: 3.2, withoutListPrice: 0 }, { key: model ? 'claude-sonnet-4-6' : 'b', providers: ['anthropic'], calls: 20, input: 120000, cacheWrite: 0, cacheRead: 80000, output: 10000, thinking: 1000, listPriceUsd: 5.4, withoutListPrice: 0 }] };
  },
};
function Sample() {
  const [connected, setConnected] = useState(true);
  window.sampleOffline = () => setConnected(false);
  const body = <main className="device-page"><DeviceUsage client={client} agents={{ a: { displayName: '甲' }, b: { displayName: '乙' } }} connected={connected} health={{ capabilities: ['usage'] }} revision={0} visible detail={false} mobile={mobile} onDetail={() => {}} /></main>;
  return mobile ? <div className="mobile-shell"><div className="mobile-page mobile-dashboard">{body}</div></div> : body;
}
createRoot(document.getElementById('root')).render(<Sample />);
