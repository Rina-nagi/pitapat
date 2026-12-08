'use strict';

async function contextWindowFor(config, pi) {
  if (config.runner === 'claude') return config.contextLimit;
  if (config.runner !== 'pi' || config.transport !== 'local' || !config.pi || !pi) return null;
  return pi.modelContextWindow(config.pi.provider, config.pi.model);
}

module.exports = contextWindowFor;
