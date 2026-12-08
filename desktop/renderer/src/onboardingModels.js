import { providerLoggedIn } from './login-text.js';
import { providerNames } from './LoginFlow.js';
import { providerUsesPoints } from '../../../kit/launch-options.mjs';

const displayName = provider => (Object.hasOwn(providerNames, provider.id) ? providerNames[provider.id] : provider.name) || provider.id;

export function onboardingModels(providers) {
  const subscriptions = providers.flatMap(provider => {
    if (providerUsesPoints(provider.id) || !provider.authTypes?.includes('oauth') || ['key', 'environment'].includes(provider.credential)) return [];
    const model = { provider: provider.id, authType: 'oauth', claudeAccountId: '', metered: false };
    const rows = providerLoggedIn(provider, 'oauth') ? [{ key: provider.id, name: displayName(provider), model }] : [];
    if (provider.id === 'claude') rows.push(...(provider.accounts || []).filter(account => account.loggedIn === true).map(account => ({ key: `claude:${account.id}`, name: `Claude · ${account.name}`, model: { ...model, claudeAccountId: account.id } })));
    return rows;
  });
  const apis = providers.filter(provider => provider.authTypes?.includes('api_key') && provider.credential === 'key' && provider.loggedIn === true)
    .map(provider => ({ key: provider.id, name: displayName(provider), model: { provider: provider.id, authType: 'api_key', claudeAccountId: '', metered: true } }));
  const points = providers.filter(provider => providerUsesPoints(provider.id) && providerLoggedIn(provider, 'oauth'))
    .map(provider => ({ key: provider.id, name: displayName(provider), model: { provider: provider.id, authType: 'oauth', claudeAccountId: '', metered: true } }));
  return { subscriptions, apis, points };
}
