const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const runCommand = require('./run-command');
const withDeadline = require('../../kit/import/withDeadline');

function invalid(message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = 'invalid_repo';
  error.statusCode = 400;
  return error;
}

function mainRepoPath(directory, topValue, commonValue) {
  const top = path.resolve(topValue.trim());
  const common = path.isAbsolute(commonValue.trim())
    ? path.resolve(commonValue.trim())
    : path.resolve(directory, commonValue.trim());
  return path.basename(common) === '.git' ? path.dirname(common) : top;
}

function gitSync(directory, ...args) {
  try {
    return execFileSync('git', ['-C', directory, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
  } catch (error) {
    throw invalid(`repository path is not inside a usable git repository: ${directory}`, error);
  }
}

function gitTimeout() {
  const error = new Error('git timed out');
  error.code = 'git_timeout';
  return error;
}

function asyncError(directory, error) {
  if (error.code === 'ENOENT') {
    const unavailable = new Error('git is unavailable');
    unavailable.code = 'git_unavailable';
    return unavailable;
  }
  if (error.code === 'ETIMEDOUT' || error.name === 'AbortError' || error.killed) {
    return gitTimeout();
  }
  return invalid(`repository path is not inside a usable git repository: ${directory}`, error);
}

async function gitFilesystem(action, deadline, now) {
  try {
    return await withDeadline(action, { deadline: deadline ?? Infinity, now });
  } catch (error) {
    if (error.code === 'source_timeout') throw gitTimeout();
    throw error;
  }
}

async function gitAsync(directory, args, timeout) {
  try {
    const { stdout } = await runCommand('git', ['-C', directory, ...args], { timeout, maxBuffer: 1024 * 1024 });
    return stdout;
  } catch (error) {
    throw asyncError(directory, error);
  }
}

function remainingTimeout(deadline, now) {
  if (deadline === null) return 5000;
  const remaining = deadline - now();
  if (remaining <= 0) throw gitTimeout();
  return Math.min(5000, remaining);
}

function gitMainRepo(value) {
  if (typeof value !== 'string' || !value.trim()) throw invalid('repository path must be a non-empty string');
  const requested = path.resolve(value);
  let stat;
  try {
    stat = fs.statSync(requested);
  } catch (error) {
    throw invalid(`repository path does not exist: ${requested}`, error);
  }
  if (!stat.isDirectory()) throw invalid(`repository path is not a directory: ${requested}`);

  const top = gitSync(requested, 'rev-parse', '--show-toplevel');
  const common = gitSync(requested, 'rev-parse', '--git-common-dir');
  return fs.realpathSync.native(mainRepoPath(requested, top, common));
}

async function gitMainRepoAsync(value, { deadline = null, now = Date.now } = {}) {
  if (typeof value !== 'string' || !value.trim()) throw invalid('repository path must be a non-empty string');
  const requested = path.resolve(value);
  let stat;
  try {
    stat = await gitFilesystem(() => fs.promises.stat(requested), deadline, now);
  } catch (error) {
    if (error.code === 'git_timeout') throw error;
    throw invalid(`repository path does not exist: ${requested}`, error);
  }
  if (!stat.isDirectory()) throw invalid(`repository path is not a directory: ${requested}`);

  const top = await gitAsync(requested, ['rev-parse', '--show-toplevel'], remainingTimeout(deadline, now));
  const common = await gitAsync(requested, ['rev-parse', '--git-common-dir'], remainingTimeout(deadline, now));
  return gitFilesystem(
    () => fs.promises.realpath(mainRepoPath(requested, top, common)), deadline, now,
  );
}

module.exports = { gitMainRepo, gitMainRepoAsync };
