import { providerNames } from './LoginFlow.js';

export function brainParts({ runner, provider, model, effort, launchReady, modelRequired }, providers) {
  return {
    provider: providerNames[provider] || providers?.find(item => item.id === provider)?.name || provider || '—',
    model: model || (modelRequired === false && launchReady === true && model === null ? '默认模型' : '—'),
    effort: runner === 'claude' || !effort ? null : effort,
  };
}

export function brainLabel(brain, providers) {
  if (!brain || typeof brain !== 'object' || Array.isArray(brain)) return '没指定（开副窗时用工作区默认的）';
  const parts = brainParts(brain, providers);
  return [parts.provider, parts.model, parts.effort].filter(Boolean).join(' · ');
}
