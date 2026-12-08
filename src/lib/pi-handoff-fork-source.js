'use strict';

const fs = require('node:fs');
const path = require('node:path');

function toolCalls(row) {
  if (row?.type !== 'message' || row.message?.role !== 'assistant'
      || !Array.isArray(row.message.content)) return [];
  return row.message.content.filter(block => block?.type === 'toolCall')
    .map(block => block.id)
    .filter(id => typeof id === 'string' && id);
}

function toolResult(row) {
  if (row?.type !== 'message' || row.message?.role !== 'toolResult') return null;
  return [row.message.toolCallId, row.message.callId]
    .find(id => typeof id === 'string' && id) || null;
}

function contextRole(row) {
  if (row?.type === 'custom_message' || row?.type === 'compaction'
      || (row?.type === 'branch_summary' && row.summary)) return 'user';
  if (row?.type !== 'message') return null;
  const role = row.message?.role;
  if (role === 'bashExecution') return row.message.excludeFromContext ? null : 'user';
  if (['custom', 'branchSummary', 'compactionSummary'].includes(role)) return 'user';
  return ['system', 'user', 'assistant', 'toolResult'].includes(role) ? role : null;
}

function activePath(rows) {
  const byId = new Map();
  let leaf = null;
  for (const item of rows.slice(1)) {
    byId.set(item.row.id, item);
    leaf = item;
  }
  const path = [];
  for (let item = leaf; item; item = item.row.parentId ? byId.get(item.row.parentId) : null) {
    path.push(item);
  }
  return path.reverse();
}

function parseRows(content) {
  const rows = [];
  let start = 0;
  while (start < content.length) {
    const newline = content.indexOf(0x0a, start);
    const end = newline < 0 ? content.length : newline + 1;
    const raw = content.subarray(start, end);
    const text = raw.toString('utf8').replace(/\r?\n$/, '');
    if (text.trim()) {
      try {
        rows.push({ row: JSON.parse(text), end });
      } catch (error) {
        if (newline < 0) break;
        const invalid = new Error(`Pi session has an invalid JSON line ending at byte ${end}`);
        invalid.code = 'invalid_pi_session';
        invalid.cause = error;
        throw invalid;
      }
    }
    start = end;
  }
  return rows;
}

class PiHandoffForkSource {
  static parseRows(content) { return parseRows(content); }
  static activePath(rows) { return activePath(rows); }

  constructor(options = {}) {
    this.fs = options.fs || fs;
  }

  create(sourceFile, root) {
    const content = this.fs.readFileSync(sourceFile);
    const rows = parseRows(content);
    if (rows[0]?.row?.type !== 'session' || typeof rows[0].row.id !== 'string') {
      throw new Error('当前 Pi 会话头不可用');
    }
    const outstanding = new Set();
    let boundary = null;
    for (const item of activePath(rows)) {
      const role = contextRole(item.row);
      if (role === 'assistant') {
        outstanding.clear();
        if (['error', 'aborted'].includes(item.row.message.stopReason)) continue;
        const calls = toolCalls(item.row);
        for (const id of calls) outstanding.add(id);
        if (calls.length === 0) boundary = item;
      } else if (role === 'user') {
        outstanding.clear();
        boundary = item;
      } else if (role === 'toolResult') {
        const result = toolResult(item.row);
        if (result) outstanding.delete(result);
        if (outstanding.size === 0) boundary = item;
      }
    }
    if (!boundary || typeof boundary.row.id !== 'string' || !boundary.row.id) {
      throw new Error('当前 Pi 会话没有干净的分叉切点');
    }
    this.fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const file = path.join(root, 'fork-source.jsonl');
    this.fs.writeFileSync(file, content.subarray(0, boundary.end), { mode: 0o600 });
    return { file, afterEntryId: boundary.row.id };
  }
}

module.exports = PiHandoffForkSource;
