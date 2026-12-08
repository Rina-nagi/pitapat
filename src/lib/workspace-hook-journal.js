'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const HookJournal = require('../../kit/core/hooks/HookJournal');

class WorkspaceHookJournal {
  constructor(windows, brands) {
    this.names = new Map(windows.map(window => [window.id, window.displayName]));
    this.unattributedPrefixes = brands.filter(brand => brand.unattributedDetailPrefix).map(brand => brand.unattributedDetailPrefix);
    this.failures = new Map();
    this.unknown = new Map();
    this.journalProblems = [];
    this.since = Date.now() - 7 * 24 * 60 * 60 * 1000;
  }

  key(event, command, unattributed) { return JSON.stringify([event, command, unattributed]); }

  merge(target, key, incoming) {
    const summary = target.get(key);
    if (!summary) { target.set(key, { ...incoming }); return; }
    summary.count += incoming.count;
    if (Date.parse(incoming.last.time) > Date.parse(summary.last.time)) summary.last = incoming.last;
  }

  failure(row, windowId) {
    if (Date.parse(row.time) < this.since) return;
    const detail = typeof row.detail === 'string' ? row.detail : '';
    const unattributed = this.unattributedPrefixes.some(prefix => detail.startsWith(prefix));
    this.merge(this.failures, this.key(row.event, row.command, unattributed), {
      event: row.event, hookName: row.command, count: 1,
      last: { time: row.time, kind: row.kind, windowId, windowName: this.names.get(windowId) ?? null, detail },
    });
  }

  record(row, windowId) {
    if (row.kind !== 'unknown_tool') {
      if (['failure', 'stop_limit'].includes(row.kind)) this.failure(row, windowId);
      return;
    }
    const known = this.unknown.get(row.toolName);
    if (!known || Date.parse(row.time) < Date.parse(known.firstSeen)) {
      this.unknown.set(row.toolName, { toolName: row.toolName, event: row.event, firstSeen: row.time,
        windowName: this.names.get(windowId) ?? null });
    }
  }

  async directory(workDir) {
    let target = await fs.realpath(workDir);
    for (const part of ['.mousecrew', 'hooks']) {
      target = path.join(target, part);
      const stat = await fs.lstat(target);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('not_plain_directory');
    }
    return target;
  }

  async read(workDir, entries) {
    let directory, files;
    try {
      directory = await this.directory(workDir);
      files = await fs.readdir(directory);
    } catch (error) {
      if (error.code !== 'ENOENT') this.journalProblems.push({ windowId: null, problem: 'cannot_read_directory' });
      return this.result(entries);
    }
    for (const file of files.sort()) {
      if (!file.endsWith('.log.jsonl')) continue;
      const windowId = file.slice(0, -'.log.jsonl'.length);
      const read = await HookJournal.readOnly(path.join(directory, file));
      for (const problem of read.problems) this.journalProblems.push({ windowId, problem });
      for (const row of read.rows) this.record(row, windowId);
    }
    return this.result(entries);
  }

  result(entries) {
    const matched = new Set();
    for (const entry of entries) {
      const key = this.key(entry.event, entry.command, false);
      const found = this.failures.get(key);
      entry.failures = found ? { count: found.count, last: found.last } : { count: 0, last: null };
      matched.add(key);
    }
    const unattributed = new Map();
    for (const [key, summary] of this.failures) {
      if (!matched.has(key)) this.merge(unattributed, JSON.stringify([summary.event, summary.hookName]), summary);
    }
    return { unattributed: [...unattributed.values()], unknownTools: [...this.unknown.values()], journalProblems: this.journalProblems };
  }
}

module.exports = WorkspaceHookJournal;
