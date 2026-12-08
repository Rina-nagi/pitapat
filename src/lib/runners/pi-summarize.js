const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const runCommand = require('../run-command');

const TIMEOUT_MS = 10 * 60 * 1000;
const MAX_BUFFER = 16 * 1024 * 1024;
const QUIET_FLAGS = [
  '--print', '--no-session', '--no-tools', '--no-extensions', '--no-skills',
  '--no-prompt-templates', '--no-context-files', '--no-mcp',
];

function failure(category) {
  const error = new Error(`pi 摘要失败（${category}）`);
  error.category = category;
  return error;
}

function spawnOf(pi) {
  const command = Array.isArray(pi?.command) ? pi.command : [];
  if (typeof command[0] !== 'string' || !command[0]) throw failure('process_error');
  if (typeof pi.provider !== 'string' || !pi.provider) throw failure('process_error');
  if (typeof pi.model !== 'string' || !pi.model) throw failure('process_error');
  const env = { ...process.env, ...(pi.env || {}) };
  if (!pi.env?.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  return {
    command: command[0],
    args: [
      ...command.slice(1), ...QUIET_FLAGS,
      '--provider', pi.provider, '--model', pi.model,
    ],
    env,
  };
}

function categoryOf(error) {
  if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EPERM') return 'process_error';
  if (error.code === 'ETIMEDOUT' || error.killed) return 'timeout';
  if (Number.isInteger(error.exitCode)) return 'exit_error';
  return 'process_error';
}

async function summarizePi(pi, prompt, { signal, timeoutMs = TIMEOUT_MS } = {}) {
  const spawn = spawnOf(pi);
  let cwd;
  try {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-summary-'));
  } catch {
    throw failure('process_error');
  }
  try {
    const { stdout } = await runCommand(spawn.command, spawn.args, {
      timeout: timeoutMs, cwd, env: spawn.env, maxBuffer: MAX_BUFFER, input: prompt, signal,
    });
    const summary = stdout.trim();
    if (!summary) throw failure('output_error');
    return summary;
  } catch (error) {
    if (error.category) throw error;
    if (error.code === 'ABORT_ERR') throw Object.assign(error, { category: 'cancelled' });
    throw failure(categoryOf(error));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

module.exports = summarizePi;