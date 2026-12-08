const { capabilitiesFor, runnerKey, runnerNames } = require('../runner-capabilities');
const ClaudeRunner = require('./claude');
const ExecRunner = require('./exec');
const PiRunner = require('./pi');

const RUNNERS = { claude: ClaudeRunner, exec: ExecRunner, pi: PiRunner, acp: require('./acp') };
const HOOK_FACTS = {
  claude: require('./claude-workspace-hooks').hookFacts,
  pi: require('./pi-workspace-hooks').hookFacts,
  acp: () => Object.values(require('../acp-providers')).flatMap(({ runtime }) => runtime.hookFacts?.() || []),
};

function workspaceHookBrands() {
  return Object.values(HOOK_FACTS).flatMap(facts => facts());
}
Object.defineProperty(workspaceHookBrands, 'runners', { get: () => Object.keys(HOOK_FACTS) });

function runnerOf(name) {
  const Runner = RUNNERS[runnerKey(name)];
  if (!Runner) throw new Error(`Unknown runner "${name}"`);
  return Runner;
}

module.exports = function createRunner(cfg, deps = {}) {
  return new (runnerOf(cfg.runner))(cfg, deps);
};

// What a runner can do is declared in ../runner-capabilities (the table and the one copy
// of what each key means). This stays as the entry point existing callers already use.
module.exports.capabilitiesFor = capabilitiesFor;
module.exports.runnerOf = runnerOf;
module.exports.runnerNames = runnerNames;
module.exports.workspaceHookBrands = workspaceHookBrands;
module.exports.washProfileFor = (cfg) => runnerOf(cfg.runner).washProfile(cfg);
module.exports.quotaProfileFor = (cfg, detectedBilling) => runnerOf(cfg.runner).quotaProfile(cfg, detectedBilling);
module.exports.recallRecordFor = (name, cfg, entries, nextSessionId) => (
  runnerOf(name).recallRecord(cfg, entries, nextSessionId)
);
module.exports.configuredContextWindow = (name, limit) => (
  module.exports.capabilitiesFor(name).fixedContextLimit ? limit : null
);
module.exports.supportsSession = (name, action) => {
  if (typeof name !== 'string' || !name) return false;
  try { return module.exports.capabilitiesFor(name)[action] === true; }
  catch { return false; }
};
