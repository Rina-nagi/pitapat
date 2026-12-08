'use strict';

const createRunner = require('./runners');

function accountOf(cfg) {
  return createRunner.quotaProfileFor(cfg).account || null;
}

function planCarry({ config, prepared }) {
  if (prepared.ok === false) return prepared;
  if (config.runner !== prepared.config.runner) return { carried: 'empty', prepared, crossedAccount: false };
  const crossedAccount = config.runner === 'claude' && accountOf(config) !== accountOf(prepared.config);
  if (crossedAccount) return { carried: 'empty', prepared, crossedAccount };
  return { carried: 'continued', prepared, crossedAccount: false };
}

function freshSessionAfterCross(manager, id, previousLocalSessionId) {
  const fresh = manager.runtime(id);
  const token = fresh.beginSessionChange({ force: true });
  const rotated = fresh.newSession(token, null, 'new', previousLocalSessionId);
  fresh.endSessionChange(token);
  if (rotated.ok === false) throw new Error(`switch: ${rotated.reason}`);
}

module.exports = { planCarry, accountOf, freshSessionAfterCross };