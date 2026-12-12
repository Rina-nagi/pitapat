'use strict';

const PiHandoffPrewrite = require('./pi-handoff-prewrite');
const ClaudeHandoffPrewrite = require('./claude-handoff-prewrite');
const AcpHandoffPrewrite = require('./acp-handoff-prewrite');
const { capabilitiesFor } = require('./runners');

const HANDOFF_PREWRITES = Object.freeze({ claude: ClaudeHandoffPrewrite, pi: PiHandoffPrewrite, acp: AcpHandoffPrewrite });

function handoffPrewriteFor(name) {
  if (!Object.hasOwn(HANDOFF_PREWRITES, name)) {
    throw new Error(`No handoff prewrite registered for runner "${name}"`);
  }
  return HANDOFF_PREWRITES[name];
}

function ensureHandoffPrewrite(id, cfg, instances, create) {
  if (instances.has(id)) return instances.get(id);
  if (cfg?.transport !== 'local' || !capabilitiesFor(cfg.runner, cfg.acp?.provider).handoffPrewrite) return null;
  const prewrite = create(cfg);
  instances.set(id, prewrite);
  return prewrite;
}

function retryHandoffPrewrite(prewrite, runtime) {
  if (!prewrite || !runtime.prepareWashRetry()) return false;
  prewrite.attempted.delete(runtime.sessionId);
  prewrite.start(runtime);
  return true;
}

function pauseHandoffPrewrite(prewrite) {
  const record = prewrite?.record;
  if (!record || record.settled) return false;
  prewrite.attempted.delete(record.sessionId);
  return prewrite.discard('窗口已点停');
}

module.exports = { HANDOFF_PREWRITES, handoffPrewriteFor, ensureHandoffPrewrite, retryHandoffPrewrite,
  pauseHandoffPrewrite };
