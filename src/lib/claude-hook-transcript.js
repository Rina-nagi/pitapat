'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { expandTilde } = require('../config');

const LIMIT = 1024 * 1024;

class ClaudeHookTranscript {
  constructor(workDir) {
    this.workDir = workDir;
    this.files = new Map();
  }

  firstWord(command) {
    let word = '', quote = null;
    for (let index = command.search(/\S/); index >= 0 && index < command.length; index += 1) {
      const char = command[index];
      if (!quote && /[\s;&|<>]/.test(char)) break;
      if (char === quote) { quote = null; continue; }
      if (!quote && (char === '"' || char === "'")) { quote = char; continue; }
      if (char === '\\' && quote !== "'" && index + 1 < command.length) {
        const next = command[index + 1];
        if (/\s/.test(next) || next === quote || next === '\\') {
          word += next;
          index += 1;
          continue;
        }
      }
      word += char;
    }
    return word;
  }

  async read(target) {
    let handle, reason = null;
    try {
      const stat = await fs.promises.stat(target);
      if (!stat.isFile() || stat.size > LIMIT) return null;
      handle = await fs.promises.open(target, 'r');
      const opened = await handle.stat();
      if (opened.isFile() && opened.size <= LIMIT) {
        const buffer = Buffer.alloc(opened.size + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead <= opened.size && buffer.subarray(0, bytesRead).includes('transcript_path')) reason = 'reads_transcript';
      }
    } catch (error) {
      reason = ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(error.code) ? null : 'script_unreadable';
    } finally {
      if (handle) {
        try { await handle.close(); }
        catch { reason = 'script_unreadable'; }
      }
    }
    return reason;
  }

  async reason(command) {
    if (command.includes('transcript_path')) return 'reads_transcript';
    const word = this.firstWord(command);
    if (!word) return null;
    const parts = word.split(/\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR(?![A-Za-z0-9_]))/g);
    if (parts.some(part => part.includes('$'))) return 'script_unreadable';
    const target = path.resolve(this.workDir, expandTilde(parts.join(this.workDir)));
    if (!this.files.has(target)) this.files.set(target, this.read(target));
    return this.files.get(target);
  }
}

module.exports = ClaudeHookTranscript;
