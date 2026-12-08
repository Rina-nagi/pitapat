const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { failure, cancelled, assertChunks, run } = require('./compressChunks');

function nonEmpty(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

class ClaudeCompressor {
  constructor({ locator, cwd, buildPrompt, spawnImpl = spawn, env = process.env }) {
    if (!locator || typeof locator.locate !== 'function') throw new TypeError('locator is required');
    if (typeof buildPrompt !== 'function') throw new TypeError('buildPrompt is required');
    if (typeof spawnImpl !== 'function') throw new TypeError('spawnImpl is required');
    if (!env || typeof env !== 'object') throw new TypeError('env must be an object');
    this.locator = locator;
    this.cwd = path.resolve(nonEmpty(cwd, 'cwd'));
    this.buildPrompt = buildPrompt;
    this.spawn = spawnImpl;
    this.env = env;
  }

  _run(command, prompt, {
    claudeHome, claudeHomeExplicit, signal, chunk, totalChunks,
  }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(cancelled());
      let child;
      try {
        child = this.spawn(command, [
          '-p', '--no-session-persistence', '--tools', '', '--strict-mcp-config',
          '--output-format', 'json',
        ], {
          cwd: this.cwd,
          env: {
            ...this.env,
            ...(claudeHomeExplicit ? { CLAUDE_CONFIG_DIR: claudeHome } : {}),
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch {
        return reject(failure(chunk, totalChunks, 'process_error'));
      }

      let settled = false;
      let stdout = '';
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value);
      };
      const abort = () => {
        try { child.kill(); } catch { /* Cancellation still owns the result. */ }
        finish(cancelled());
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (data) => { stdout += data; });
      child.stdout.once('error', () => finish(failure(chunk, totalChunks, 'process_error')));
      child.stderr.resume();
      child.stdin.once('error', () => finish(failure(chunk, totalChunks, 'process_error')));
      child.once('error', () => finish(failure(chunk, totalChunks, 'process_error')));
      child.once('close', (code) => {
        if (code !== 0) return finish(failure(chunk, totalChunks, 'exit_error'));
        let output;
        try { output = JSON.parse(stdout); }
        catch { return finish(failure(chunk, totalChunks, 'output_error')); }
        if (output?.is_error === true) {
          return finish(failure(chunk, totalChunks, 'model_error'));
        }
        if (typeof output?.result !== 'string' || !output.result.trim()) {
          return finish(failure(chunk, totalChunks, 'output_error'));
        }
        return finish(null, output.result);
      });
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
      try { child.stdin.end(prompt); }
      catch { finish(failure(chunk, totalChunks, 'process_error')); }
      return undefined;
    });
  }

  async compress({ chunks, claudeHome, claudeHomeExplicit, signal, onProgress }) {
    assertChunks(chunks);
    nonEmpty(claudeHome, 'claudeHome');
    if (typeof claudeHomeExplicit !== 'boolean') {
      throw new TypeError('claudeHomeExplicit must be a boolean');
    }
    if (signal?.aborted) throw cancelled();

    try { fs.mkdirSync(this.cwd, { recursive: true }); }
    catch { throw failure(1, chunks.length, 'process_error'); }
    let command;
    try { command = await this.locator.locate(); }
    catch { throw failure(1, chunks.length, 'locate_error'); }
    if (!command) throw failure(1, chunks.length, 'not_installed');

    return run({
      chunks,
      signal,
      onProgress,
      buildPrompt: this.buildPrompt,
      compressChunk: (prompt, context) => this._run(command, prompt, {
        ...context, claudeHome, claudeHomeExplicit,
      }),
    });
  }
}

module.exports = ClaudeCompressor;
