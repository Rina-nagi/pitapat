const path = require('node:path');
const findGitBash = require('../../kit/core/background/findGitBash');
const runCommand = require('./run-command');

const PROBE_TIMEOUT_MS = 15_000;
const BIN_DIRECTORY = path.resolve(__dirname, '../../bin');
const PYTHON_CHECK = 'mousecrew-tool --check-python';

function withBinOnPath(environment) {
  const key = Object.keys(environment).find(name => name.toUpperCase() === 'PATH') || 'PATH';
  const value = environment[key];
  return { ...environment, [key]: value ? `${BIN_DIRECTORY}${path.delimiter}${value}` : BIN_DIRECTORY };
}

function parsePythonCheck(text) {
  const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const line = lines[lines.length - 1];
  if (!line) return null;
  const versioned = /^(ok|old) (\d+\.\d+\.\d+)$/.exec(line);
  if (versioned) return { state: versioned[1], version: versioned[2] };
  if (line === 'broken' || line === 'missing') return { state: line };
  return null;
}

function timedOut(error) {
  return error?.killed === true || error?.code === 'ETIMEDOUT';
}

async function probePython({ executable, runCommand, environment }) {
  if (!executable) return { state: 'unknown' };
  return runCommand(executable, ['-c', PYTHON_CHECK], { timeout: PROBE_TIMEOUT_MS, env: withBinOnPath(environment) }).then(
    ({ stdout }) => parsePythonCheck(stdout) || { state: 'unknown' },
    error => (timedOut(error) ? { state: 'unknown' } : parsePythonCheck(error?.stdout) || { state: 'unknown' }),
  );
}

async function probe({ platform, findGitBash, runCommand, environment }) {
  let gitBash = null, executable = '/bin/sh';
  if (platform === 'win32') {
    try { executable = findGitBash(); gitBash = { found: true }; }
    catch { executable = null; gitBash = { found: false }; }
  }
  return { platform, gitBash, python: await probePython({ executable, runCommand, environment }) };
}

function createHostPrerequisites({
  platform = process.platform,
  findGitBash: locateGitBash = findGitBash,
  runCommand: run = runCommand,
  environment = process.env,
} = {}) {
  let memo = null, pending = null;
  function read() {
    if (memo) return Promise.resolve(memo);
    if (pending) return pending;
    const attempt = probe({ platform, findGitBash: locateGitBash, runCommand: run, environment })
      .catch(() => ({ platform, gitBash: platform === 'win32' ? { found: false } : null, python: { state: 'unknown' } }))
      .then(value => {
        if (value.python.state !== 'unknown') memo = value;
        return value;
      });
    const tracked = attempt.finally(() => { if (pending === tracked) pending = null; });
    pending = tracked;
    return tracked;
  }
  return read;
}

module.exports = { createHostPrerequisites, readHostPrerequisites: createHostPrerequisites(), parsePythonCheck };