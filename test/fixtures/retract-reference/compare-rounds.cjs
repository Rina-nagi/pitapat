'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const createRoundsRouter = require('../../../src/routes/rounds');
const { open } = require('../../../src/db');
const ConversationRepository = require('../../../src/lib/ConversationRepository');
const RetractService = require('../../../src/lib/retract-service');
const ReferenceService = require('./retract-service');

function instantiate(root, state, Service) {
  const store = open(path.join(root, 'store.db'));
  const repository = new ConversationRepository(store);
  if (state.missingIndex) store.db.exec('DROP INDEX IF EXISTS idx_messages_session');
  const archive = { ready: true, directory: path.join(root, 'archive'), repository };
  const file = path.join(root, 'session.jsonl');
  const runtime = {
    localSessionId: 'current', sessionId: 'pi-session',
    sessions: [{ localSessionId: 'current', startedAt: '2026-01-02T00:00:00.000Z' }],
    currentSessionFile: () => file, retractionBlocked: () => null,
    beginRetraction: () => ({}), stopForRetraction: async () => {},
    clearRetractedTitle: () => null, restoreRetractedTitle: () => {},
    removeRetractedQueue: () => {}, endRetraction: () => {},
    ...state.runtime,
  };
  const config = { id: 'window', transport: 'local', runner: 'pi', workDir: root, ...state.config };
  const manager = { get: id => id === 'window' ? config : null, runtime: () => runtime, discardHandoffPrewrite: () => {} };
  const service = new Service({ manager, store, archive, traces: { clean() {} } });
  return { store, repository, archive, runtime, manager, service };
}

function errorView(error) {
  return { status: error.status || 500, code: error.code, message: error.message };
}

async function result(action) {
  try { return { value: await action() }; }
  catch (error) { return { error: errorView(error) }; }
}

function clone(root, label, state, Service) {
  const directory = path.join(root, label);
  const original = path.join(root, 'original');
  fs.cpSync(original, directory, { recursive: true, errorOnExist: true });
  const instance = instantiate(directory, state, Service);
  const update = instance.store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?');
  for (const row of instance.store.db.prepare('SELECT id, metadata FROM messages WHERE metadata IS NOT NULL').all()) {
    const metadata = row.metadata.replaceAll(original, directory);
    if (metadata !== row.metadata) update.run(metadata, row.id);
  }
  return { directory, ...instance };
}

function retainedFiles(directory) {
  const upload = path.join(directory, '.mousecrew', 'uploads', 'window');
  if (!fs.existsSync(upload)) return [];
  return fs.readdirSync(upload, { recursive: true, withFileTypes: true })
    .filter(item => item.isFile()).map(item => path.relative(upload, path.join(item.parentPath, item.name))).sort();
}

function publicRemoval(value) {
  if (value.error) return { status: value.error.status, body: { error: value.error.message, code: value.error.code } };
  const { text, attachments, rounds, manifest } = value.value;
  return { status: 200, body: { ok: true, text, attachments, removed: { rounds, messageIds: manifest.messageIds } } };
}

async function request(instance, method, suffix, body) {
  const app = express();
  app.use(express.json());
  app.use(createRoundsRouter({ manager: instance.manager, store: instance.store, conversationArchive: instance.archive,
    dbPath: path.join(instance.directory, 'store.db'), agentBroadcast() {} }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const options = method === 'POST' ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {};
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agent/window/rounds${suffix}`, options);
    return { status: response.status, body: await response.json() };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function compare(root, state, from, limit, targetIds, options = {}) {
  const view = clone(root, 'view', state, RetractService);
  const reference = new ReferenceService({ manager: view.manager, store: view.store, archive: view.archive, traces: { clean() {} } });
  if (options.beforeCompare) await options.beforeCompare(view, path.join(root, 'original'));
  const legacyList = await result(() => reference.list('window'));
  if (options.allowedDifference === 'bad-selected') assert.equal(legacyList.error?.status, 500);
  else assert.equal(legacyList.error, undefined);
  const expected = legacyList.value?.rounds || [];
  const pageResponse = await request(view, 'GET', `?from=${from}&limit=${limit}`);
  assert.equal(pageResponse.status, 200);
  const page = pageResponse.body;
  const pageEnd = page.next === null ? Infinity : page.next;
  const expectedPage = expected.filter(round => round.messageId >= from && round.messageId < pageEnd);
  for (const { after, ...item } of expectedPage) assert.deepEqual(page.rounds.find(row => row.messageId === item.messageId), item);
  const ids = targetIds.length || page.rounds.length
    ? [...new Set([...targetIds, ...expected.map(item => item.messageId), ...page.rounds.map(item => item.messageId)])] : [];
  for (const id of ids) {
    const one = await request(view, 'GET', `?messageId=${id}`);
    if (options.activeNonPrivate) assert.deepEqual(one, { status: 409, body: { error: '这一轮现在不能撤回', code: 'round_unavailable' } });
    const oldRound = expected.find(item => item.messageId === id);
    const old = clone(root, `old-${id}`, state, ReferenceService);
    if (options.afterClick) Object.assign(old.runtime, options.afterClick);
    const oldResult = await result(() => old.service.retract('window', id, 'retract'));
    const oldRetained = old.store.msg.all.all('dm-window');
    const oldRows = oldRetained.map(row => row.id);
    const oldFiles = retainedFiles(old.directory);
    const uploadRoot = path.join(old.directory, '.mousecrew', 'uploads', 'window');
    for (const row of oldRetained) {
      let metadata;
      try { metadata = JSON.parse(row.metadata || '{}'); } catch { continue; }
      if (!Array.isArray(metadata?.attachments)) continue;
      for (const record of metadata.attachments) {
        if (!record || typeof record.path !== 'string') continue;
        const originalPath = record.path.replace(old.directory, path.join(root, 'original'));
        if (fs.existsSync(originalPath) && record.path.startsWith(`${uploadRoot}${path.sep}`)) {
          assert.ok(oldFiles.includes(path.relative(uploadRoot, record.path)), `retained attachment missing: ${record.path}`);
        }
      }
    }
    old.store.close();
    const current = clone(root, `new-${id}`, state, RetractService);
    let started = false;
    if (options.allowedDifference === 'bad-selected') current.runtime.beginRetraction = () => { started = true; return {}; };
    if (options.afterClick) Object.assign(current.runtime, options.afterClick);
    const newResult = await request(current, 'POST', '/retract', { messageId: id });
    const newRows = current.store.msg.all.all('dm-window').map(row => row.id);
    const newFiles = retainedFiles(current.directory);
    current.store.close();
    if (options.allowedDifference === 'bad-before-bound') {
      assert.equal(oldResult.error?.status, 409);
      assert.equal(one.status, 200);
      assert.equal(newResult.status, 200);
      assert.ok(newResult.body.removed.messageIds.includes(id));
    } else if (options.allowedDifference === 'bad-selected') {
      assert.equal(started, false);
      assert.equal(oldResult.error?.status, 500);
      assert.deepEqual(one, { status: 409, body: { error: '这一轮现在不能撤回', code: 'round_unavailable' } });
      assert.deepEqual(newResult, one);
      assert.deepEqual(newRows, oldRows);
      const regeneration = clone(root, `regenerate-${id}`, state, RetractService);
      let regenerationStarted = false;
      regeneration.runtime.beginRetraction = () => { regenerationStarted = true; return {}; };
      const regenerated = await request(regeneration, 'POST', '/regenerate', { messageId: id });
      assert.equal(regenerationStarted, false);
      assert.deepEqual(regenerated, one);
      assert.deepEqual(regeneration.store.msg.all.all('dm-window').map(row => row.id), oldRows);
      regeneration.store.close();
    } else if (options.allowedDifference === 'protected-bad-attachment') {
      assert.equal(oldResult.error?.status, 500);
      assert.equal(one.status, 409);
      assert.equal(newResult.status, 409);
      assert.deepEqual(newRows, oldRows);
    } else {
      if (oldRound) assert.deepEqual(one, { status: 200, body: { round: oldRound } });
      else if (oldResult.error && !options.afterClick) assert.deepEqual(one, publicRemoval(oldResult));
      assert.deepEqual(newResult, publicRemoval(oldResult));
      assert.deepEqual(newRows, oldRows);
    }
    assert.deepEqual(newFiles, oldFiles);
    if (options.compareRegenerate) {
      const regeneration = clone(root, `regenerate-${id}`, state, RetractService);
      const regenerated = await request(regeneration, 'POST', '/regenerate', { messageId: id });
      assert.deepEqual(regenerated, one);
      regeneration.store.close();
    }
  }
  view.store.close();
  return { expected, page };
}

module.exports = { compare, instantiate };
