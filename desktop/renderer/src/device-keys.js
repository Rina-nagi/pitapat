import { providerNames } from './LoginFlow.js';
import { acpCredentialText } from './login-text.js';

const apiNames = Object.freeze({ 'openai-completions': 'OpenAI 格式', 'anthropic-messages': 'Claude 格式' });

export function providerDisplayName(provider) {
  return providerNames[provider.id] || provider.name;
}

export function credentialText(provider) {
  switch (provider.credential) {
    case 'key': return '填的钥匙';
    case 'environment': return `这台环境变量里的（${provider.authLabel || '—'}）`;
    case 'oauth': return '浏览器登录';
    case 'claude': return 'Claude Code 自己的登录';
    default: return acpCredentialText(provider.credential) || (provider.custom === true && provider.loggedIn !== true ? '没存钥匙' : '登着（看不出是哪种）');
  }
}

export function providerEndpointText(provider) {
  if (!(provider.authTypes || []).includes('api_key')) return '';
  return `${provider.baseUrl || '网址未提供'} · ${apiNames[provider.api] || '接口格式未知'}`;
}

export function providerModelText(providerId, modelsByProvider = {}) {
  const models = modelsByProvider[providerId] || [];
  if (!models.length) return '';
  const first = models[0]?.id || models[0]?.name || '';
  return models.length > 1 ? `${first} 等 ${models.length} 个模型` : first;
}

export function windowCount(providerId, agents) {
  return Object.values(agents || {}).filter(agent => agent.provider === providerId && agent.launchReady !== false).length;
}

export function canSwapKey(provider) {
  return (provider.credential === 'key' || provider.credential === 'environment')
    && (provider.authTypes || []).includes('api_key');
}

export function canDeleteProvider(provider) {
  if (provider.custom === true) return true;
  return provider.credential === 'key' && (provider.authTypes || []).includes('api_key');
}

export function keyRows(providers, agents, { manage = false, models = {} } = {}) {
  return (providers || [])
    .filter(provider => provider.loggedIn === true || (manage && provider.custom === true))
    .map(provider => ({
      id: provider.id,
      name: providerDisplayName(provider),
      custom: provider.custom === true,
      magpie: provider.magpie === true,
      credential: provider.credential ?? null,
      credentialText: manage && provider.credential === 'key' ? '已存钥匙' : credentialText(provider),
      endpointText: manage ? providerEndpointText(provider) : '',
      modelText: manage ? providerModelText(provider.id, models) : '',
      windows: windowCount(provider.id, agents),
      canSwap: canSwapKey(provider) || (manage && provider.custom === true && (provider.authTypes || []).includes('api_key')),
      canEdit: manage && provider.custom === true && provider.magpie !== true,
      canDelete: manage && canDeleteProvider(provider),
    }));
}
