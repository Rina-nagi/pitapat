const path = require('node:path');

function accountOf(cfg) {
  const explicit = typeof cfg?.claudeHomeExplicit === 'boolean'
    ? cfg.claudeHomeExplicit
    : typeof cfg?.claudeHome === 'string' && cfg.claudeHome !== '';
  if (!explicit || typeof cfg?.claudeHome !== 'string' || !cfg.claudeHome) return null;
  return path.basename(cfg.claudeHome);
}

module.exports = function quotaProfile(cfg) {
  const account = accountOf(cfg);
  return { identity: 'claude', billing: 'subscription', quotaWindow: 'all', ...(account ? { account } : {}) };
};
module.exports.accountOf = accountOf;
