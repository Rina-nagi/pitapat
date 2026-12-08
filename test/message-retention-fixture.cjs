'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { setImmediate: immediate } = require('node:timers/promises');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const { DatabaseMaintenance } = require('../src/lib/db-maintenance');
const { RETENTION_MS } = require('../src/lib/MessageRetentionStore');

const NOW = Date.parse('2026-12-01T00:00:00.000Z');
const OLD = new Date(NOW - RETENTION_MS - 1000).toISOString();
const RECENT = new Date(NOW - RETENTION_MS + 1000).toISOString();
const ORIGINAL = JSON.stringify({ localSessionId: 'session', retractBoundary: { at: 4 },
  executionTurnId: 'execution', extra: ['preserve'], turn: { version: 1, id: 'turn', other: { a: 1 }, items: [
    { type: 'text', text: '答复原文' }, { type: 'thought', text: '思考正文' },
    { type: 'tool', id: 'tool-1', name: 'read', status: 'done', display: '读取', durationMs: 9,
      input: { file: 'private' }, output: '工具输出', startedAt: 7, unexpected: '删掉' },
    { type: 'flow', data: { note: 'preserve' } }, { type: 'future', payload: 'preserve' }, null,
  ] } });

function fixture(t) {
  const { root } = temporaryRoot(t);
  const dbPath = path.join(root, '中文 空格.db');
  const store = open(dbPath);
  const conversations = new ConversationRepository(store);
  const logs = [];
  const controllers = [];
  t.after(async () => {
    for (const controller of controllers) {
      const running = controller.running;
      controller.stop();
      if (running) await running;
    }
    await store.close();
  });
  const insert = store.db.prepare('INSERT INTO messages (id, channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?, ?)');
  const add = (id, { role = 'assistant', ts = OLD, metadata = ORIGINAL } = {}) => {
    insert.run(id, 'dm-test', role, '正文不能变', ts, metadata);
  };
  const row = id => store.db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  const controller = () => {
    const value = new DatabaseMaintenance({ dbPath, say: (level, text) => logs.push({ level, text }) });
    controllers.push(value);
    return value;
  };
  return { root, dbPath, store, db: store.db, conversations, logs, add, row, controller };
}

function run(controller, options = {}) {
  const result = controller.run({ now: NOW, batchSize: 2, ...options });
  controller.worker?.ref();
  return result;
}

async function waitFor(read, description, ms = 5000) {
  const until = performance.now() + ms;
  let last;
  for (;;) {
    if (performance.now() >= until) assert.fail(`等待 ${description} 超时；最后读回 ${JSON.stringify(last)}`);
    last = read();
    if (last) return last;
    await immediate();
  }
}

module.exports = { fixture, run, waitFor, NOW, OLD, RECENT, ORIGINAL };
