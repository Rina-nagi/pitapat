'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

class HookJournal {
  static maxEntries = 1000;

  static async readOnly(file) {
    let handle;
    try {
      const before = await fs.promises.lstat(file);
      if (!before.isFile()) return { rows: [], problems: ['not_plain_file'] };
      handle = await fs.promises.open(file, 'r');
      const opened = await handle.stat();
      if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) {
        return { rows: [], problems: ['file_changed'] };
      }
      return HookJournal.readLines(await handle.readFile({ encoding: 'utf8' }));
    } catch {
      return { rows: [], problems: ['cannot_read'] };
    } finally {
      if (handle) {
        try { await handle.close(); }
        catch { return { rows: [], problems: ['cannot_close'] }; }
      }
    }
  }

  static readLines(text) {
    const rows = [], problems = [];
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      if (!lines[index].trim()) continue;
      let row;
      try { row = JSON.parse(lines[index]); } catch {
        problems.push(`invalid_json at line ${index + 1}`);
        continue;
      }
      if (!row || typeof row !== 'object' || typeof row.time !== 'string'
          || !Number.isFinite(Date.parse(row.time)) || typeof row.event !== 'string' || typeof row.kind !== 'string'
          || (row.kind === 'unknown_tool' ? typeof row.toolName !== 'string' : typeof row.command !== 'string')) {
        problems.push(`invalid_row at line ${index + 1}`);
      } else rows.push(row);
    }
    return { rows, problems };
  }

  constructor(file, assertWritePath) {
    if (typeof assertWritePath !== 'function') throw new TypeError('workspace hooks: missing assertJournalWritePath');
    this.assertWritePath = assertWritePath;
    this.file = file;
    this.lock = `${file}.lock`;
    this.seen = `${file}.seen.json`;
  }

  read(file, missing) {
    try {
      if (!fs.lstatSync(file).isFile()) throw new Error('workspace hook journal must be a plain file');
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return missing;
      throw error;
    }
  }

  parse(text) {
    try { return JSON.parse(text); } catch { throw new Error('workspace hook journal contains invalid JSON'); }
  }

  replace(file, text) {
    this.assertWritePath();
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
      this.assertWritePath();
      fs.renameSync(temp, file);
    } finally {
      this.assertWritePath();
      fs.rmSync(temp, { force: true });
    }
  }

  async acquire() {
    const deadline = Date.now() + 5000;
    while (true) {
      this.assertWritePath();
      try { return fs.openSync(this.lock, 'wx', 0o600); } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (Date.now() >= deadline) throw new Error('workspace hook journal is locked');
        await delay(10);
      }
    }
  }

  async append({ event, command = '', kind, detail = '', toolName }) {
    const lock = await this.acquire();
    try {
      this.assertWritePath();
      const names = this.parse(this.read(this.seen, '[]'));
      if (!Array.isArray(names) || names.some(name => typeof name !== 'string')) {
        throw new Error('workspace hook journal has an invalid seen-name list');
      }
      const seen = new Set(names);
      if (kind === 'unknown_tool' && seen.has(toolName)) return;
      const lines = this.read(this.file, '').split('\n').filter(Boolean);
      if (kind === 'unknown_tool' && lines.some(line => {
        const row = this.parse(line);
        return row.kind === kind && row.toolName === toolName;
      })) {
        seen.add(toolName);
        this.replace(this.seen, JSON.stringify([...seen]));
        return;
      }
      const row = { time: new Date().toISOString(), event, command, kind, detail, ...toolName && { toolName } };
      this.assertWritePath();
      fs.appendFileSync(this.file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
      lines.push(JSON.stringify(row));
      if (lines.length > HookJournal.maxEntries) {
        this.replace(this.file, `${lines.slice(-HookJournal.maxEntries).join('\n')}\n`);
      }
      if (kind === 'unknown_tool') {
        seen.add(toolName);
        this.replace(this.seen, JSON.stringify([...seen]));
      }
    } finally {
      fs.closeSync(lock);
      this.assertWritePath();
      fs.unlinkSync(this.lock);
    }
  }
}

module.exports = HookJournal;
