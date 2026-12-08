'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { StatementSync } = require('node:sqlite');
const express = require('express');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const archiveMessage = require('../kit/core/conversationArchive/ArchiveMessage');
const createRoundsRouter = require('../src/routes/rounds');

async function countStatements(action) {
  const saved = {};
  let count = 0;
  for (const method of ['all', 'get', 'run', 'iterate']) {
    saved[method] = StatementSync.prototype[method];
    StatementSync.prototype[method] = function counted(...args) {
      count += 1;
      return saved[method].apply(this, args);
    };
  }
  try { return { result: await action(), count }; }
  finally { for (const method of Object.keys(saved)) StatementSync.prototype[method] = saved[method]; }
}

function marker(entryId) {
  return { runner: 'pi', sessionId: 'pi-session', boundary: { sessionId: 'pi-session', entryId },
    turnId: `turn-${entryId}`, startedAfterMessageId: 1, preceding: [], queuedMessageIds: [] };
}

async function boot(t, archiveCount) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rounds-budget-'));
  const store = open(path.join(root, 'store.db'));
  const directory = path.join(root, 'archive');
  fs.mkdirSync(directory);
  const sessionFile = path.join(root, 'session.jsonl');
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: 'session', id: 'pi-session' })}\n${JSON.stringify({ type: 'message', id: 'head', parentId: null })}\n`);
  const window = { id: 'window', displayName: '一号鼠', workspace: 'seat', runner: 'pi', pi: { model: 'pi-model' } };
  const metadata = { dm: true, localSessionId: 'local-session', retractBoundary: marker('head') };
  const row = store.msg.insert.run('dm-window', 'user', '可以撤回的这一轮', '2026-01-01T00:00:00.000Z', JSON.stringify(metadata));
  const target = store.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(row.lastInsertRowid));
  const own = archiveMessage(target, window).entry;
  const entries = Array.from({ length: archiveCount }, (_, at) => ({ ...own, messageId: 1000 + at, content: `旧档第 ${at} 条` }));
  fs.writeFileSync(path.join(directory, 'seat.jsonl'), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');

  const repository = new ConversationRepository(store);
  const archive = { ready: true, directory, repository };
  const runtime = { localSessionId: 'local-session', sessionId: 'pi-session', currentSessionFile: () => sessionFile,
    sessions: [{ localSessionId: 'local-session', startedAt: '2025-12-31T23:59:59.000Z' }], retractionBlocked: () => null };
  const manager = { get: id => id === 'window' ? { id: 'window', transport: 'local', runner: 'pi' } : null,
    runtime: () => runtime };
  const app = express();
  app.use(express.json());
  app.use(createRoundsRouter({ manager, store, conversationArchive: archive, logbook: null, userReports: null,
    dbPath: path.join(root, 'store.db'), agentBroadcast: () => {}, sendMessage: async () => ({ ok: true }) }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${server.address().port}`, repository, own };
}

async function rounds(base, query = '') {
  const response = await fetch(`${base}/api/agent/window/rounds${query}`);
  assert.equal(response.status, 200);
  return response.json();
}

test('GET rounds asks the database the same amount for 3 and 30 archived entries, and stays under 20', async t => {
  const small = await boot(t, 3);
  const big = await boot(t, 30);

  const few = await countStatements(() => rounds(small.base, '?from=1'));
  const many = await countStatements(() => rounds(big.base, '?from=1'));
  assert.equal(few.result.rounds.length, 1, JSON.stringify(few.result));
  assert.deepEqual(many.result, few.result);
  assert.equal(many.count, few.count);
  assert.ok(many.count <= 20, `这一次请求查库 ${many.count} 次`);

  const oneByOne = await countStatements(() => {
    for (const entry of Array.from({ length: 30 }, (_, at) => ({ ...big.own, messageId: 1000 + at }))) {
      big.repository.archiveMessageId(entry, { partition: '', workspaceId: 'seat' });
    }
  });
  assert.ok(oneByOne.count > many.count * 5, `逐条版 ${oneByOne.count} 次、批量版 ${many.count} 次`);
});

test('GET rounds without from or messageId is refused before touching the database', async t => {
  const { base } = await boot(t, 30);
  const refused = await countStatements(async () => {
    const response = await fetch(`${base}/api/agent/window/rounds`);
    return { status: response.status, body: await response.json() };
  });
  assert.equal(refused.result.status, 400);
  assert.equal(refused.result.body.code, 'invalid_query');
  assert.equal(refused.count, 0, `不带参数却查库 ${refused.count} 次`);
});

for (const query of ['?from=1&limit=1', '?messageId=1']) {
  test(`GET rounds ${query} keeps the database query count bounded as the old archive grows`, async t => {
    const small = await boot(t, 3);
    const big = await boot(t, 30);
    const few = await countStatements(() => rounds(small.base, query));
    const many = await countStatements(() => rounds(big.base, query));
    assert.deepEqual(many.result, few.result);
    assert.equal(many.count, few.count);
    assert.ok(many.count <= 20, `这一次请求查库 ${many.count} 次`);
  });
}