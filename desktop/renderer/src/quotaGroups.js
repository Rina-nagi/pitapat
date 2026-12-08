import { quotaKey } from './roomEvents.js';
import { accountName } from './accountName.js';

export function quotaFor(quotas, own, provider) {
  const wanted = quotaKey(own?.provider ? own : { provider });
  return own ? { ...own, ...quotas[wanted] } : quotas[wanted];
}

export function quotaGroups({ own, quotas, providers }) {
  if (!own?.provider) return null;
  const entries = new Map([[quotaKey(own), own]]);
  for (const quota of Object.values(quotas || {})) {
    if (quota?.provider === own.provider && !entries.has(quotaKey(quota))) entries.set(quotaKey(quota), quota);
  }
  if (!own.account && entries.size === 1) return null;
  const [first, ...rest] = [...entries].map(([key, quota]) => ({ key, quota, name: accountName(providers, quota) }));
  return [{ ...first, own: true }, ...rest.sort((left, right) => left.name.localeCompare(right.name))];
}
