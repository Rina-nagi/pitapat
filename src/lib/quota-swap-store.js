'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { defaultClaudeHome } = require('../config');
const { windowRestoreConfig } = require('./runners/window-config');

const STATES = new Set(['switching', 'away', 'failed', 'returning', 'collected']);
const text = value => typeof value === 'string' && value.length > 0;
const date = value => text(value) && Number.isFinite(Date.parse(value));
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const brain = value => object(value) && text(value.runner) && text(value.provider)
  && (value.model === null || typeof value.model === 'string');

function account(value) { return value === undefined || text(value); }

function validSwap(row) {
  return object(row) && text(row.workspace) && text(row.provider) && account(row.account) && date(row.resetsAt)
    && object(row.fallback) && brain(row.fallback.brain) && object(row.windows)
    && Array.isArray(row.returned) && row.returned.every(text)
    && typeof row.returnNotified === 'boolean' && typeof row.backupNotified === 'boolean';
}

function validWindow(row) {
  return object(row) && STATES.has(row.state) && brain(row.from) && brain(row.to)
    && object(row.restoreBody) && text(row.restoreBody.runner)
    && typeof row.failureNotified === 'boolean';
}

function createQuotaSwapStore({ directory, say }) {
  const file = path.join(directory, 'quota-swaps.json');

  function read() {
    const empty = { version: 1, swaps: [], notices: [] };
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.swaps) || !Array.isArray(data.notices)) {
        throw new Error('invalid quota swaps');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') say('warn', `额度换模型记录读不到（${error.code || 'invalid format'}）`);
      return empty;
    }
    for (const row of data.swaps) {
      if (!validSwap(row)) { say('warn', '无效的额度换模型记录已忽略'); continue; }
      for (const [id, window] of Object.entries(row.windows)) {
        if (!text(id) || !validWindow(window)) {
          delete row.windows[id];
          say('warn', '无效的额度换模型窗口记录已忽略');
        }
      }
      if (Object.keys(row.windows).length) empty.swaps.push(row);
      else say('warn', '没有有效窗口的额度换模型记录已忽略');
    }
    for (const row of data.notices) {
      if (object(row) && text(row.workspace) && text(row.provider) && account(row.account) && date(row.resetsAt)) empty.notices.push(row);
      else say('warn', '无效的额度换模型告知记录已忽略');
    }
    return empty;
  }

  function update(change) {
    const data = read();
    const result = change(data);
    if (!data.swaps.length && !data.notices.length) {
      try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      return result;
    }
    const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, file);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch {}
      throw error;
    }
    return result;
  }

  function windowBrains(window) {
    return { from: window.from, to: window.to };
  }

  function seat(id) {
    const swap = read().swaps.find(row => Object.hasOwn(row.windows, id));
    const window = swap?.windows[id];
    if (!window || !['switching', 'away', 'returning'].includes(window.state)) return null;
    return { provider: swap.provider, ...windowBrains(window),
      resetsAt: swap.resetsAt, state: window.state };
  }

  function capture(cfg) {
    return { runner: cfg.runner, model: cfg.model || '', effort: cfg.effort || '',
      permissions: cfg.permissions, contextLimit: cfg.contextLimit,
      ...windowRestoreConfig(cfg, { defaultClaudeHome }) };
  }

  return { file, read, update, seat, capture, windowBrains };
}

module.exports = { createQuotaSwapStore };
