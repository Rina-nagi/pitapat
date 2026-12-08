import { backendNow, since } from './deviceClock.js';

export const tokenCount = n => n == null ? '—' : n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n >= 1000 ? `${+(n / 1000).toFixed(1)}k` : String(n);

export const windowLabel = minutes => !(minutes > 0) ? 'Window' : minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;

export const usedText = percent => percent == null ? '—' : `${+percent.toFixed(1)}% used`;

export const quotaWindowName = window => window.model ? window.model[0].toUpperCase() + window.model.slice(1) : (!(window.minutes > 0) ? '额度' : window.minutes % 1440 === 0 ? `${window.minutes / 1440} 天` : window.minutes % 60 === 0 ? `${window.minutes / 60} 小时` : `${window.minutes} 分钟`);

export const usedPercent = percent => percent == null ? '—' : `${+percent.toFixed(1)}%`;

export const contextText = (context, label = 'Context:') => `${label} ${tokenCount(context?.tokens)}/${tokenCount(context?.window)}`;

export const metered = { label: '计费：', value: '按量计费' };

export function quotaAgo(quota, now) {
  const age = since(quota?.observedAt, backendNow(quota?.clock, now));
  return age == null || age < 60_000 ? null : age >= 86_400_000 ? `${Math.floor(age / 86_400_000)} 天前` : age >= 3_600_000 ? `${Math.floor(age / 3_600_000)} 小时前` : `${Math.floor(age / 60_000)} 分钟前`;
}
