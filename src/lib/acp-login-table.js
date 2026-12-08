'use strict';

const { ACP_PROVIDERS } = require('../../kit/acp-providers.mjs');

function validateAcpOwners(pi, claude, acp) {
  if (!pi || !claude) throw new TypeError('Pi and Claude login owners are required');
  if (!acp || typeof acp !== 'object' || Array.isArray(acp)) {
    throw new TypeError('ACP login owners are required');
  }
  for (const [provider, owner] of Object.entries(acp)) {
    if (typeof provider !== 'string' || !provider.trim() || !owner) {
      throw new TypeError('ACP login owners are required');
    }
  }
  return acp;
}

function acpProviderFallback(provider) {
  const description = ACP_PROVIDERS[provider] || {};
  return {
    id: provider,
    name: description.name || provider,
    authTypes: ['oauth'],
    credential: provider,
    loggedIn: false,
  };
}

function acpProviderName(provider) {
  return ACP_PROVIDERS[provider]?.name || provider;
}

function acpNotInstalled({ provider, name, command, installUrl }) {
  return Object.assign(new Error(`${name} CLI is not installed.`), {
    code: 'acp_not_installed', installUrl, provider, command, name,
  });
}

function acpModelsUnavailable({ provider, name, command, cause }) {
  return Object.assign(new Error(`${name} models are unavailable.`), {
    code: 'acp_models_unavailable', cause, provider, command, name,
  });
}

module.exports = {
  validateAcpOwners, acpProviderFallback, acpProviderName, acpNotInstalled, acpModelsUnavailable,
};
