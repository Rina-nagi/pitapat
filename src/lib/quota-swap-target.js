'use strict';

const { overLine } = require('./quota-line');
const { quotaProfileFor } = require('./runners');

function loggedOut(brain, rows, workspaceBrain) {
  if (!rows) return false;
  if (brain.runner !== 'claude') return Boolean(workspaceBrain.loggedOutError(brain, rows));
  const provider = rows.find(row => row.id === brain.provider);
  return brain.account ? !provider?.accounts?.some(account => account.id === brain.account && account.loggedIn)
    : !provider?.defaultLoggedIn;
}

async function quotaSwapTarget({ setting, trigger, quotaStore, workspaceBrain, manager, now, stillConfigured }) {
  const profile = quotaProfileFor(workspaceBrain.toWindowConfig(setting.brain), await workspaceBrain.billing(setting.brain));
  if (!stillConfigured()) return null;
  const quota = quotaStore.forWindow(profile);
  if (quotaStore.sameQuota(quota, trigger)) return { reason: 'same' };
  const rows = await workspaceBrain.providers();
  if (!stillConfigured()) return null;
  if (loggedOut(setting.brain, rows, workspaceBrain)) return { reason: 'login' };
  await manager.refreshProviderQuota(quota.provider);
  if (!stillConfigured()) return null;
  const over = overLine(quotaStore.forWindow(profile), setting.at, profile.quotaWindow, now());
  return { reason: over.length ? 'quota' : null };
}

module.exports = quotaSwapTarget;
