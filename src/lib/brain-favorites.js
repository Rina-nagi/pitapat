'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWrite } = require('./atomic-file');
const { isRunner } = require('./runner-capabilities');

const VERSION = 2;
const FILE = 'brain-favorites.json';
const LIMIT = 12;
const KEYS = new Set(['runner', 'provider', 'model', 'account']);
const ENTRY_KEYS = new Set(['id', 'brain']);

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function keyOf(brain) {
  return [brain.runner, brain.provider, brain.model || '', brain.account || ''].join('\u0000');
}

function broken(state) {
  return new Error(`invalid_brain_favorites: ${state}`);
}

function createBrainFavorites({ directory, workspaceBrain, say = () => {} }) {
  const file = path.join(directory, FILE);

  function shapeOf(brain) {
    if (!isObject(brain) || Object.keys(brain).some(key => !KEYS.has(key))) return null;
    if (!isRunner(brain.runner)) return null;
    if (typeof brain.provider !== 'string' || !brain.provider) return null;
    if (brain.model !== undefined && brain.model !== null && typeof brain.model !== 'string') return null;
    if (brain.account !== undefined && brain.account !== null && typeof brain.account !== 'string') return null;
    return brain;
  }

  function checked(brain) {
    const shape = shapeOf(brain);
    if (!shape) return { ok: false };
    const result = workspaceBrain.validate(shape);
    return result.ok ? { ok: true, brain: result.brain } : { ok: false };
  }

  function entriesOf(value) {
    if (!isObject(value) || value.version !== VERSION || !Array.isArray(value.favorites)) {
      throw broken('expected { version, favorites: [] }');
    }
    return value.favorites.map((row) => {
      const extra = isObject(row) ? Object.keys(row).find(key => !ENTRY_KEYS.has(key)) : 'not an object';
      if (extra) throw broken(`favorite entry has ${extra}`);
      if (typeof row.id !== 'string' || !row.id) throw broken('favorite entry has no id');
      const brain = shapeOf(row.brain);
      if (!brain) throw broken(`favorite entry ${row.id} is not a brain`);
      return { id: row.id, brain };
    });
  }

  function unreadable(error) {
    say('warn', `常用模型表读不出来，按坏文件处理：${error.message}`, { kind: 'brain-favorites' });
    return { ok: false, status: 500, error: '常用模型表读不出来', code: 'brain_favorites_unreadable' };
  }

  function read() {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { ok: true, favorites: [] };
      return unreadable(error);
    }
    let entries;
    try {
      entries = entriesOf(JSON.parse(text));
    } catch (error) {
      return unreadable(error);
    }
    return { ok: true, favorites: entries };
  }

  function save(favorites) {
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      atomicWrite(fs, file, `${JSON.stringify({ version: VERSION, favorites })}\n`);
    } catch (error) {
      say('warn', `常用模型表写不进去：${error.message}`, { kind: 'brain-favorites' });
      return { ok: false, status: 500, error: '常用模型存不进去', code: 'brain_favorites_write_failed' };
    }
    return { ok: true, favorites };
  }

  function usable(brain, rows) {
    const target = checked(brain);
    if (!target.ok) return false;
    if (target.brain.runner === 'claude') {
      const provider = rows.find(row => row.id === target.brain.provider);
      return target.brain.account
        ? Boolean(provider?.accounts?.some(account => account.id === target.brain.account && account.loggedIn))
        : Boolean(provider?.defaultLoggedIn);
    }
    return workspaceBrain.loggedOutError(target.brain, rows) === null;
  }

  function hiddenCount(entries, rows) {
    return entries.filter(entry => !usable(entry.brain, rows)).length;
  }

  function candidates(rows) {
    return rows.filter(row => row.loggedIn).map(row => ({
      runner: row.runner,
      provider: row.id,
      name: row.name,
      models: (row.models || []).map(model => ({ id: model.id, name: model.name })),
      ...(row.modelsProblem ? { modelsProblem: row.modelsProblem } : {}),
      ...(row.accounts ? {
        defaultLoggedIn: Boolean(row.defaultLoggedIn),
        accounts: row.accounts.filter(account => account.loggedIn)
          .map(account => ({ id: account.id, ...(account.subscriptionType ? { subscriptionType: account.subscriptionType } : {}) })),
      } : {}),
    }));
  }

  function visible(entries, rows) {
    return entries.filter(entry => usable(entry.brain, rows))
      .map(entry => ({ id: entry.id, brain: entry.brain }));
  }

  function add(brain) {
    const target = checked(brain);
    if (!target.ok) return { ok: false, status: 400, error: '模型不完整', code: 'invalid_brain' };
    const stored = read();
    if (!stored.ok) return stored;
    const key = keyOf(target.brain);
    const existing = stored.favorites.find(entry => keyOf(entry.brain) === key);
    if (existing) return { ok: true, favorite: existing, created: false };
    if (stored.favorites.length >= LIMIT) {
      return { ok: false, status: 409, error: `常用模型最多 ${LIMIT} 条`, code: 'favorites_full' };
    }
    const favorite = { id: crypto.randomBytes(6).toString('hex'), brain: target.brain };
    const saved = save([...stored.favorites, favorite]);
    if (!saved.ok) return saved;
    return { ok: true, favorite, created: true };
  }

  function remove(id) {
    const stored = read();
    if (!stored.ok) return stored;
    if (!stored.favorites.some(entry => entry.id === id)) {
      return { ok: false, status: 404, error: 'not_favorite', code: 'not_favorite' };
    }
    const saved = save(stored.favorites.filter(entry => entry.id !== id));
    if (!saved.ok) return saved;
    return { ok: true, id };
  }

  return { add, candidates, check: checked, hiddenCount, keyOf, limit: LIMIT, read, remove, save, shapeOf, usable, visible };
}

module.exports = { createBrainFavorites, LIMIT };