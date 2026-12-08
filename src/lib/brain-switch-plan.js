'use strict';

const { windowBrain } = require('./order-brain');
const { planCarry } = require('./claude-session-carry');
const { hasResumableContent } = require('./session-handoff');
const { transcribeBlockers, transcribeFits } = require('./brain-switch-carry');

async function transcribeEarlyPlan({ manager, fsImpl, windowSize, id, prepared, runtime, collected }) {
  const config = manager.get(id);
  const plan = planCarry({ config, prepared });
  const hasContent = (!collected || config.side.resume !== 'fresh')
    && (hasResumableContent(config, runtime) || runtime.startupBlocked());
  const before = { plan, hasContent, brain: windowBrain(config), sessionId: runtime.sessionId };
  if (plan.ok === false || plan.carried === 'continued' || !hasContent) return before;
  const blocked = await (collected ? transcribeFits : transcribeBlockers)({
    fsImpl, config, prepared, runtime, windowSize,
  });
  return blocked ? { refusal: blocked } : before;
}

module.exports = transcribeEarlyPlan;
