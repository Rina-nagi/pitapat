'use strict';

const ClaudeHookFiles = require('./claude-hook-files');
const ClaudeHookPlan = require('./claude-hook-plan');
const claudeHookGlobals = require('./claude-hook-globals');
const { workspaceHookBrands } = require('./runners');

async function claudeHookPreview(workDir, windows) {
  const files = new ClaudeHookFiles(workDir);
  const snapshot = await files.snapshot();
  const plan = await new ClaudeHookPlan(snapshot, workspaceHookBrands(), files.root).build();
  const globals = await claudeHookGlobals(windows, snapshot.sources);
  return { fingerprint: snapshot.fingerprint, sources: plan.sources(), movable: plan.movable,
    staying: plan.staying, already: plan.already, ...globals,
    after: { manifestChars: plan.manifestChars, limits: plan.limits } };
}

module.exports = claudeHookPreview;
