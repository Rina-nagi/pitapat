const { spawnSync } = require('node:child_process');

function runWindowsSteps(steps) {
  let step = steps.next();
  while (!step.done) {
    const { executable, args, options } = step.value;
    step = steps.next(spawnSync(executable, args, options));
  }
  return step.value;
}

module.exports = runWindowsSteps;
