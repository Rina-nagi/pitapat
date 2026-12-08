// Pi runner's usage-row signal, moved out of pi.js so the runner file stays
// under its line budget. The shape is what pi.js produced, plus stepMs for the
// speed line.

// One usage row's numbers and names, from pi's usage object (the shape of a
// reply's usage and of a compaction result's usage alike). stepMs is the call's
// output-streaming time the runner measured; null when no start was seen (a
// compaction's summary call, or a call that emitted no content block).
function usageSignal(usage, { billing, provider, model, stepMs = null }) {
  return {
    type: 'usage',
    input: Number.isFinite(usage.input) ? usage.input : null,
    cacheRead: Number.isFinite(usage.cacheRead) ? usage.cacheRead : null,
    cacheWrite: Number.isFinite(usage.cacheWrite) ? usage.cacheWrite : null,
    output: Number.isFinite(usage.output) ? usage.output : null,
    reasoning: Number.isFinite(usage.reasoning) ? usage.reasoning : null,
    listPriceUsd: (usage.cost && Number.isFinite(usage.cost.total)) ? usage.cost.total : null,
    billing,
    provider,
    model,
    stepMs,
  };
}

module.exports = { usageSignal };
