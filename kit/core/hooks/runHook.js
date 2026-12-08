'use strict';

const { performance } = require('node:perf_hooks');
const hookTimeout = require('./hookTimeout');

const DEADLINE_FAILURE = '这次调用的总时限用完';

function observe(child, output, finish, stop) {
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', data => { output.stdout += data; });
  child.stderr.on('data', data => { output.stderr += data; });
  child.stdin.on('error', error => {
    if (!['EPIPE', 'EOF'].includes(error.code)) stop(`stdin failed (${error.code || 'error'})`);
  });
  child.once('error', error => { output.failure = `start failed (${error.code || 'error'})`; finish(); });
  child.once('close', code => { output.code = code; finish(); });
}

function runHook(hook, event, { workDir, env, startGroup, stopGroup, signal, deadline }) {
  if (signal?.aborted) return Promise.resolve({ cancelled: true });
  if (deadline !== undefined && deadline <= performance.now()) return Promise.resolve({ failure: DEADLINE_FAILURE });
  return new Promise((resolve, reject) => {
    const output = { stdout: '', stderr: '' };
    let handle, timer, stopping, finished = false;
    const abort = () => stop(null, true);
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      Promise.resolve(stopping).then(() => resolve(output), reject);
    };
    const stop = (failure, cancelled = false) => {
      if (finished || stopping) return;
      Object.assign(output, { failure, cancelled });
      stopping = Promise.resolve().then(() => stopGroup(handle));
      stopping.catch(reject);
    };
    try {
      handle = startGroup(hook.command, { cwd: workDir, env: { ...env, CLAUDE_PROJECT_DIR: workDir } });
      observe(handle.child, output, finish, stop);
      const timeout = hookTimeout(hook, event.hook_event_name);
      const remaining = deadline === undefined ? timeout : deadline - performance.now();
      timer = setTimeout(() => stop(remaining < timeout ? DEADLINE_FAILURE : `timed out after ${timeout / 1000}s`),
        Math.min(timeout, remaining));
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      handle.child.stdin.end(JSON.stringify(event));
    } catch (error) {
      if (handle?.child?.pid) stop(`start failed (${error.code || 'error'})`);
      else { output.failure = `start failed (${error.code || 'error'})`; finish(); }
    }
  });
}

module.exports = runHook;
