const { runnerKey } = require('../runner-capabilities');
const { mergeWindowEnvironment } = require('../window-env');
const withoutWindowAccess = require('../../../kit/core/background/withoutWindowAccess');

const SHELL_ENVIRONMENTS = {
  claude: () => null,
  exec: () => null,
  pi: cfg => cfg.pi?.env ?? null,
  acp: cfg => cfg.acp?.env ?? null,
};

function shellEnvironmentFor(cfg) {
  return SHELL_ENVIRONMENTS[runnerKey(cfg.runner)](cfg);
}

function buildShellEnvironment(cfg) {
  return withoutWindowAccess(mergeWindowEnvironment(process.env, cfg.env, shellEnvironmentFor(cfg)));
}

module.exports = { shellEnvironmentFor, buildShellEnvironment };
