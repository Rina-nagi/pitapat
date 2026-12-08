'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const { REMINDER_PREFIX } = require('./app-reminder');

function recoveryTask(sessionId, entry) {
  return { key: JSON.stringify([sessionId, entry.id, entry.runId, entry.startedAt]),
    description: entry.description || entry.name || entry.subagentType || '没写说明',
    startedAt: entry.startedAt, outputFile: entry.outputFile || null };
}

function validTask(task) {
  return task && typeof task.key === 'string' && typeof task.description === 'string'
    && typeof task.startedAt === 'string' && Number.isFinite(Date.parse(task.startedAt))
    && (task.outputFile === null || typeof task.outputFile === 'string');
}

function reminder(tasks) {
  const lines = tasks.map(task => {
    const output = task.outputFile && fs.existsSync(task.outputFile)
      ? `输出文件：${task.outputFile}` : `输出文件已不在了${task.outputFile ? `（原路径：${task.outputFile}）` : '（没有记录到路径）'}`;
    return `- ${task.description.replace(/\s+/g, ' ')}；开始于 ${task.startedAt}；${output}`;
  });
  return [`${REMINDER_PREFIX}下面这些后台任务已经被壳子收掉，不会接着跑；壳子没看到它们怎么结束的：`,
    ...lines, '要结果就自己重起，不要再等它们接着跑。'].join('\n');
}

class BackgroundRecovery {
  constructor({ dataDir, name, say }) {
    this.file = path.join(dataDir, `background_${name}.json`);
    this.say = say;
    this.loaded = false;
    this.active = [];
    this.pending = new Map();
    this.saved = null;
  }

  load() {
    if (this.loaded) return;
    let stored = { active: [], pending: [] };
    try {
      stored = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!stored || !Array.isArray(stored.active) || !Array.isArray(stored.pending)
          || ![...stored.active, ...stored.pending].every(validTask)) throw new Error('invalid record');
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.say('error', `background recovery read failed: ${error.code || 'INVALID_RECORD'}`);
        throw new Error('background recovery record could not be read');
      }
    }
    this.saved = JSON.stringify(stored);
    for (const task of [...stored.pending, ...stored.active]) this.pending.set(task.key, task);
    this.loaded = true;
  }

  save() {
    const content = JSON.stringify({ active: this.active, pending: [...this.pending.values()] });
    if (content === this.saved) return true;
    try {
      atomicWrite(fs, this.file, content);
      this.saved = content;
      if (!this.active.length && !this.pending.size) {
        try { fs.unlinkSync(this.file); }
        catch (error) {
          if (error.code !== 'ENOENT') this.say('warn', `background recovery empty record cleanup failed: ${error.code || 'REMOVE_FAILED'}`);
        }
      }
      return true;
    } catch (error) {
      this.say('error', `background recovery save failed: ${error.code || 'WRITE_FAILED'}`);
      return false;
    }
  }

  record(sessionId, session, signal) {
    if (signal.processGone || (!this.loaded && !session.active.size)) return;
    try { this.load(); } catch { return false; }
    this.active = [...session.active].map(id => session.entries.get(id))
      .filter(entry => !entry.finished && !['completed', 'failed', 'cancelled', 'stopped'].includes(entry.status))
      .map(entry => recoveryTask(sessionId, entry)).sort((left, right) => left.key.localeCompare(right.key));
    return this.save();
  }

  stop(sessionId, session) {
    if (!this.loaded && !session.active.size) return;
    try { this.load(); } catch { return false; }
    for (const id of session.active) {
      const entry = session.entries.get(id);
      if (!entry.finished && !['completed', 'failed', 'cancelled', 'stopped'].includes(entry.status)) {
        const task = recoveryTask(sessionId, entry);
        this.pending.set(task.key, task);
      }
    }
    this.active = [];
    return this.save();
  }

  snapshot(opts) {
    if (opts.verbatim || (typeof opts.source === 'string' && opts.source.startsWith('meeting:'))) return null;
    this.load();
    if (!this.save()) throw new Error('background recovery state could not be saved');
    if (!this.pending.size) return null;
    const tasks = [...this.pending.values()];
    return { keys: tasks.map(task => task.key), reminder: reminder(tasks) };
  }

  consume(note) {
    if (!note) return true;
    for (const key of note.keys) this.pending.delete(key);
    return this.save();
  }

  remove() {
    fs.rmSync(this.file, { force: true });
    this.loaded = true;
    this.active = [];
    this.pending.clear();
    this.saved = JSON.stringify({ active: this.active, pending: [] });
  }
}

module.exports = BackgroundRecovery;
