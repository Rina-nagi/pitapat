const compactionWindow = require('../core/compaction/compactionWindow');

module.exports = function autoCompact(pi) {
  async function apply(ctx, startingSession) {
    const model = ctx.model;
    if (!model) return;
    const native = ctx.modelRegistry.find(model.provider, model.id);
    const usage = ctx.getContextUsage();
    const tokens = usage ? usage.tokens : null;
    const plan = compactionWindow({ nativeWindow: native ? native.contextWindow : null, tokens });
    if (!plan) return;
    if (!plan.fits && startingSession) {
      console.error(`auto-compact: this session already holds ${tokens} tokens, more than the 256k-class window; it keeps the model's own window and the switch takes effect from the next session`);
    }
    if (plan.contextWindow === model.contextWindow) return;
    // setModel re-derives the thinking level from pi's saved defaults, which would drop the
    // level this process was started with.
    const thinking = pi.getThinkingLevel();
    if (!(await pi.setModel({ ...model, contextWindow: plan.contextWindow }))) {
      throw new Error(`Could not set the context window for ${model.provider}/${model.id}: provider credentials are not configured`);
    }
    pi.setThinkingLevel(thinking);
  }

  pi.on('session_start', (_event, ctx) => apply(ctx, true));
  pi.on('model_select', (_event, ctx) => apply(ctx, false));
};
