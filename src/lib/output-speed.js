// One window's output speed, from the steps the runners time. This is
// the only place the arithmetic lives: both runners just report each call's
// streaming duration on its usage signal; the rolling window, the sum, the
// model-change reset and the rounding are all here.

const STEP_LIMIT = 20;
const MIN_STEP_MS = 500;

class OutputSpeed {
  constructor() {
    this.steps = [];
    this.lastModel = null;
  }

  // step.ms     — ms from the call's first content block to its usage row, or
  //               null when the call never emitted a content block
  // step.tokens — the call's output tokens as recorded on the usage row
  // step.model  — the model named on the usage row (the previous counted step's
  //               model decides whether the window starts over; steps that are
  //               not counted leave the comparison untouched)
  // Returns the speed object to publish, or null when the step is not counted.
  step({ ms, tokens, model = null }) {
    if (!Number.isFinite(ms) || ms < MIN_STEP_MS) return null;
    if (!(typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0)) return null;
    if (model !== this.lastModel) {
      this.steps.length = 0;
      this.lastModel = model;
    }
    this.steps.push({ tokens, ms });
    if (this.steps.length > STEP_LIMIT) this.steps.shift();
    return this.speed();
  }

  speed() {
    if (!this.steps.length) return null;
    let tokens = 0;
    let ms = 0;
    for (const step of this.steps) { tokens += step.tokens; ms += step.ms; }
    return { tokensPerSecond: Math.round((tokens / (ms / 1000)) * 10) / 10, steps: this.steps.length };
  }
}

module.exports = OutputSpeed;
