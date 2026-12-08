'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

const { O_RDONLY, O_WRONLY, O_APPEND } = fs.constants;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NEWLINE = 10;

class TurnRecord {
  static beside(snapshotPath) {
    return `${snapshotPath}.turn.jsonl`;
  }

  constructor(file, assertWritePath) {
    this.file = file;
    this.assertWritePath = assertWritePath;
  }

  row(type, sessionId, content) {
    const uuid = crypto.randomUUID();
    const text = JSON.stringify({ type, uuid, sessionId, timestamp: new Date().toISOString(),
      message: { role: type, content } });
    return { uuid, text: `${text}\n` };
  }

  open(flags) {
    try {
      if (!fs.lstatSync(this.file).isFile()) throw new Error('workspace hooks: turn record must be a plain file');
      return fs.openSync(this.file, flags | O_NOFOLLOW);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  start(sessionId, prompt) {
    this.assertWritePath();
    try { fs.unlinkSync(this.file); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const { uuid, text } = this.row('user', sessionId, prompt);
    fs.writeFileSync(this.file, text, { flag: 'wx', mode: 0o600 });
    return uuid;
  }

  append(type, sessionId, content) {
    this.assertWritePath();
    const handle = this.open(O_WRONLY | O_APPEND);
    if (handle === null) return false;
    try { fs.writeFileSync(handle, this.row(type, sessionId, content).text); } finally { fs.closeSync(handle); }
    return true;
  }

  prompt(sessionId, text) {
    return this.append('user', sessionId, text);
  }

  tools(sessionId, events) {
    return this.append('assistant', sessionId, events.map(event => ({ type: 'tool_use',
      ...event.tool_use_id != null && { id: event.tool_use_id }, name: event.tool_name, input: event.tool_input })));
  }

  firstLine() {
    const handle = this.open(O_RDONLY);
    if (handle === null) return null;
    try {
      const chunks = [], buffer = Buffer.alloc(64 * 1024);
      for (let position = 0, read; (read = fs.readSync(handle, buffer, 0, buffer.length, position)); position += read) {
        const end = buffer.subarray(0, read).indexOf(NEWLINE);
        chunks.push(Buffer.from(buffer.subarray(0, end < 0 ? read : end)));
        if (end >= 0) break;
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally { fs.closeSync(handle); }
  }

  belongsTo(turn) {
    if (!turn) return false;
    this.assertWritePath();
    const line = this.firstLine();
    if (line === null) return false;
    try {
      const row = JSON.parse(line);
      return row?.type === 'user' && row.uuid === turn;
    } catch { return false; }
  }

  stop(sessionId, turn, text) {
    if (!this.belongsTo(turn)) return null;
    return this.append('assistant', sessionId, [{ type: 'text', text }]) ? this.file : null;
  }
}

module.exports = TurnRecord;
