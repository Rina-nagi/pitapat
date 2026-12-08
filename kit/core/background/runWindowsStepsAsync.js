const { execFile } = require('node:child_process');
const readWindowsProcesses = require('./readWindowsProcesses');
const WindowsProcessReader = require('./WindowsProcessReader');

const processReader = new WindowsProcessReader();

async function runWindowsStepsAsync(steps) {
  let step = steps.next();
  while (!step.done) {
    const { executable, args, options: { input, ...options } } = step.value;
    if (args[2] === '-EncodedCommand' && (() => {
      const readerStep = readWindowsProcesses([]).next().value;
      return executable === readerStep.executable && args[3] === readerStep.args[3];
    })()) {
      const { result, finish } = await processReader.read(step.value);
      try {
        step = steps.next(result);
        finish(true);
      } catch (error) {
        finish(false);
        throw error;
      }
      continue;
    }
    const result = await new Promise(resolve => {
      let inputError;
      const child = execFile(executable, args, options, (error, stdout, stderr) => resolve({
        error: inputError || (error && !Number.isInteger(error.code)
          ? Object.assign(new Error(`Windows process execution failed: ${error.code || error.signal}`), { code: error.code })
          : undefined),
        status: error ? (Number.isInteger(error.code) ? error.code : null) : 0,
        signal: error?.signal || null,
        stdout,
        stderr,
      }));
      child.stdin?.on('error', error => { inputError = error; });
      child.stdin?.end(input);
    });
    step = steps.next(result);
  }
  return step.value;
}

module.exports = runWindowsStepsAsync;
