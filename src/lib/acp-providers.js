'use strict';

const { ACP_PROVIDERS } = require('../../kit/acp-providers.mjs');
const KiroLogin = require('./KiroLogin');
const AntigravityLogin = require('./AntigravityLogin');

const ACP_LOGINS = {
  kiro: Object.freeze({ login: KiroLogin, description: ACP_PROVIDERS.kiro, runtime: require('./runners/acp-kiro') }),
  antigravity: Object.freeze({ login: AntigravityLogin, description: ACP_PROVIDERS.antigravity,
    runtime: require('./runners/acp-antigravity') }),
};

function acpQuotaSources(deps) {
  return Object.fromEntries(Object.entries(ACP_LOGINS).filter(([, { runtime }]) => runtime.quotaSource)
    .map(([id, { runtime }]) => [id, deps.acpQuotas?.[id] || runtime.quotaSource]));
}

function createAcpCreditLedgers(manager) {
  const ledgers = Object.fromEntries(Object.entries(ACP_LOGINS).filter(([, { runtime }]) => runtime.createCreditLedger)
    .map(([id, { runtime }]) => [id, runtime.createCreditLedger({ directory: manager.deps.dataDir, logbook: manager.deps.logbook })]));
  return agent => ledgers[manager.get(agent)?.acp?.provider]?.take(agent, manager.instances.get(agent)?.runner);
}

Object.defineProperties(ACP_LOGINS, { acpQuotaSources: { value: acpQuotaSources },
  createAcpCreditLedgers: { value: createAcpCreditLedgers } });
module.exports = Object.freeze(ACP_LOGINS);
