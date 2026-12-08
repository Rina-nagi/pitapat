'use strict';

const { capabilitiesFor, washProfileFor } = require('./runners');

// This is the window's explicitly selected wash policy, not a measurement of the
// provider's context capacity (nor the unrelated configured contextLimit).
function washRule(cfg) {
  const rule = { modes: [], fixedLimit: null, hintTokens: null, hintOnlyWhenOff: false };
  if (cfg.transport && cfg.transport !== 'local') return rule;
  const capabilities = capabilitiesFor(cfg.runner);
  const profile = washProfileFor(cfg).rule;
  return { ...profile,
    modes: profile.modes.filter(mode => mode !== 'compactions' || capabilities.compactionCount),
    fixedLimit: capabilities.fixedContextLimit ? profile.fixedLimit : null };
}

function validateAutoWashShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['enabled', 'by', 'limit'].includes(key))
      || typeof value.enabled !== 'boolean') return 'autoWash.enabled 必须是布尔值，且只接受 enabled、by、limit。';
  if (!['tokens', 'compactions'].includes(value.by)) return 'autoWash.by 必须是 tokens 或 compactions。';
  if (!Number.isSafeInteger(value.limit) || value.limit <= 0) return 'autoWash.limit 必须是正整数。';
  return null;
}

function validateAutoWash(value, cfg) {
  const error = validateAutoWashShape(value);
  if (error) return error;
  const rule = washRule(cfg);
  if (!rule.modes.includes(value.by)) return `此窗口支持的自动洗脸方式：${rule.modes.join('、') || '无'}。`;
  if (rule.fixedLimit !== null && value.limit !== rule.fixedLimit) return `此窗口的自动洗脸阈值固定为 ${rule.fixedLimit}。`;
  return null;
}

function autoWashSettings(cfg) {
  const rule = washRule(cfg);
  const by = rule.modes[0] || 'tokens';
  const stored = cfg.autoWash || {
    enabled: false, by, limit: by === 'compactions' ? 1 : (rule.fixedLimit ?? 200000),
  };
  const autoWash = rule.fixedLimit !== null && stored.by === by
    ? { ...stored, limit: rule.fixedLimit }
    : stored;
  return { autoWash: { ...autoWash }, washRule: rule,
    autoWashActive: autoWash.enabled === true && validateAutoWash(autoWash, cfg) === null };
}

function thresholdReached(cfg, status) {
  const { autoWash, autoWashActive, washRule: rule } = autoWashSettings(cfg);
  if (!autoWashActive) return false;
  // Use the runtime's compactions; do not manufacture a second counter here.
  const value = autoWash.by === 'tokens' ? status.context?.tokens : status.compactions;
  const limit = autoWash.by === 'tokens' ? tokenLimit(autoWash, rule, status) : autoWash.limit;
  return Number.isFinite(value) && Number.isFinite(limit) && value >= limit;
}

function tokenLimit(autoWash, rule, status) {
  const window = status.context?.window;
  return Number.isFinite(rule.compactionPercent) && Number.isFinite(window) && window > 0
    ? Math.min(autoWash.limit, Math.floor(window * (rule.compactionPercent - 10) / 100))
    : autoWash.limit;
}

function washLimit(cfg, status) {
  const { autoWash, autoWashActive, washRule: rule } = autoWashSettings(cfg);
  if (!autoWashActive || autoWash.by !== 'tokens') return null;
  return tokenLimit(autoWash, rule, status);
}

function prewriteThresholdReached(cfg, status, reserveTokens) {
  const { autoWash, autoWashActive, washRule: rule } = autoWashSettings(cfg);
  if (!autoWashActive || !capabilitiesFor(cfg.runner, cfg.acp?.provider).handoffPrewrite) return false;
  const tokens = status.context?.tokens;
  if (autoWash.by === 'tokens') {
    return Number.isFinite(tokens)
      && tokens >= Math.max(0, tokenLimit(autoWash, rule, status) - 30_000);
  }
  if (!capabilitiesFor(cfg.runner).compactionCount) return false;
  const compactions = status.compactions;
  const contextWindow = status.context?.window;
  return Number.isFinite(compactions)
    && compactions >= autoWash.limit - 1
    && compactions < autoWash.limit
    && Number.isFinite(tokens)
    && Number.isFinite(contextWindow)
    && Number.isFinite(reserveTokens)
    && reserveTokens >= 0
    && tokens >= contextWindow - reserveTokens - 100_000;
}

// The session's one automatic attempt is recorded on its ledger entry; read it
// back the same way currentSessionHasContent finds that entry.
function autoWashAttempted(runtime) {
  const current = runtime.sessions.find(entry => (
    runtime.localSessionId
      ? entry.localSessionId === runtime.localSessionId
      : entry.sessionId === runtime.sessionId));
  return current?.autoWashAttempted === true;
}

module.exports = {
  washRule, autoWashSettings, validateAutoWashShape, validateAutoWash,
  thresholdReached, prewriteThresholdReached, washLimit, autoWashAttempted,
};
