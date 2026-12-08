'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { boot, normalizeAgent, TOKEN } = require('./routes-helpers.cjs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const ConversationExport = require('../desktop/main/ConversationExport');

async function live(t) {
  const { root, home } = temporaryRoot(t);
  const workspaces = [{ id: 'desk', displayName: 'Export', workDir: home }];
  const raw = [{ id: 'one', workspace: 'desk', workDir: home, transport: 'local', runner: 'exec',
    exec: { command: process.execPath, args: ['--version'] } }];
  const h = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), {}, { workspaces, agents: raw });
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(h.dir, 'main-agent.json'), JSON.stringify({ workspace: 'desk' }));
  const reports = [];
  t.mock.method(h.ctx.dispatcher, 'deliverDirect', async (_id, msg) => { reports.push(msg); });
  const archive = h.ctx.conversationArchive, repository = archive.repository, store = h.ctx.store;
  assert.equal(archive.backfill({ created: true }).ready, true);
  const window = h.ctx.manager.get('one');
  let serial = 0;
  const insert = (content, caller = 'dm', at) => {
    const result = store.msg.insert.run('dm-one', 'assistant', content,
      at || new Date(Date.UTC(2026, 0, 1) + ++serial * 1000).toISOString(),
      JSON.stringify({ localSessionId: 'session-one', caller }));
    const row = store.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(result.lastInsertRowid));
    archive.record(row, window); return row;
  };
  const seed = (total, excluded = 0) => store.transaction(() => {
    for (let i = 0; i < total; i++) {
      if (i === 200) for (let j = 0; j < excluded; j++) insert(`excluded-${j}`, 'meeting');
      insert(`speech-${i}`);
    }
  })();
  const expected = kind => archive.sourceFor(window).filter(entry => kind !== 'session'
    || (entry.windowId === window.id && entry.localSessionId === 'session-one'));
  const start = (kind, dialog, beforeRead) => {
    const filePath = path.join(home, `${kind}.jsonl`), calls = [];
    const mainFrame = {}, contents = { mainFrame, isDestroyed: () => false };
    const event = { sender: contents, senderFrame: mainFrame };
    const mainWindow = { webContents: contents, isDestroyed: () => false };
    const service = new ConversationExport({ connection: () => ({ baseUrl: h.base, token: TOKEN }),
      mainWindow: () => mainWindow, dialog: { showSaveDialog: async () => {
        if (dialog) await dialog(); return { canceled: false, filePath };
      } }, fetchImpl: async (...args) => {
        calls.push(args[0]); if (beforeRead) await beforeRead(calls.length);
        return fetch(...args);
      } });
    const input = kind === 'workspace' ? { kind, workspaceId: 'desk' } : { kind, windowId: 'one', localSessionId: 'session-one' };
    return { filePath, calls, run: () => service.export(event, input) };
  };
  return { ...h, root, home, reports, archive, repository, store, window, insert, seed, expected, start };
}

const lines = file => fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));

test('real backend and fetch export both scopes across long excluded runs without a rate report', async t => {
  const h = await live(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (let i = 0; i < 31; i++) assert.equal((await h.call('GET', '/api/group/history?limit=10')).status, 200);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.reports.filter(text => text.includes('在 2 秒里来了 31 次')).length, 1, 'report outlet positive control');
  h.reports.length = 0;
  h.seed(1100, 6200);
  for (const kind of ['workspace', 'session']) {
    const expected = h.expected(kind), job = h.start(kind);
    assert.deepEqual(await job.run(), { ok: true, count: 1100 });
    assert.deepEqual(lines(job.filePath), expected);
    assert.equal(job.calls.length, 37);
    for (const url of job.calls) assert.equal(new URL(url).searchParams.get('limit'), '200');
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.reports.filter(text => text.includes('在 2 秒里来了')), [], 'report outlet has no export rate report');
  assert.deepEqual(fs.readdirSync(h.home).filter(name => name.startsWith('.mousecrew-export-')), []);
});

for (const kind of ['workspace', 'session']) test(`dialog-time changes keep first page bounds for ${kind}`, async t => {
  const h = await live(t); h.seed(1000);
  const expected = h.expected(kind), removed = expected[700];
  const job = h.start(kind, async () => {
    h.insert('new-early', 'dm', '2020-01-01T00:00:00.000Z');
    h.insert('new-late', 'dm', '2030-01-01T00:00:00.000Z');
    h.repository.deleteMessages('one', [removed.messageId]);
  });
  fs.writeFileSync(job.filePath, 'original');
  const result = await job.run();
  assert.deepEqual(lines(job.filePath), expected.filter(entry => entry.messageId !== removed.messageId), 'dialog arrivals never enter the file');
  assert.deepEqual(result, { ok: true, count: 999 });
  assert.equal(job.calls.filter(url => !new URL(url).searchParams.has('cursor')).length, 1);
});

for (const kind of ['workspace', 'session']) test(`reused ids keep surviving originals exactly once for ${kind}`, async t => {
  const h = await live(t); h.seed(1000);
  const expected = h.expected(kind), removed = expected.slice(-3);
  const job = h.start(kind, async () => {
    h.repository.deleteMessages('one', removed.map(row => row.messageId));
    const a = h.insert('reused-one'), b = h.insert('reused-two');
    assert.ok(a.id <= expected.at(-1).messageId && b.id <= expected.at(-1).messageId);
  });
  assert.deepEqual(await job.run(), { ok: true, count: 997 });
  assert.deepEqual(lines(job.filePath), expected.slice(0, -3));
});

test('mid-write arrivals stay out and only unread deleted originals disappear', async t => {
  const h = await live(t); h.seed(1000);
  const expected = h.expected('workspace'), written = expected[0], unread = expected[700];
  const job = h.start('workspace', null, async read => {
    if (read !== 2) return;
    h.insert('new-early', 'dm', '2020-01-01T00:00:00.000Z');
    h.insert('new-late', 'dm', '2030-01-01T00:00:00.000Z');
    h.repository.deleteMessages('one', [written.messageId, unread.messageId]);
  });
  const result = await job.run();
  assert.deepEqual(lines(job.filePath), expected.filter(entry => entry.messageId !== unread.messageId));
  assert.deepEqual(result, { ok: true, count: 999 });
});

test('real backend exit between pages is a read failure with no retry or replacement', async t => {
  const h = await live(t); h.seed(1000);
  const job = h.start('workspace', null, async read => { if (read === 2) await h.close(); });
  fs.writeFileSync(job.filePath, 'original');
  const result = await job.run();
  assert.equal(result.error.code, 'archive_unavailable'); assert.equal(job.calls.length, 2);
  assert.equal(fs.readFileSync(job.filePath, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(h.home), ['workspace.jsonl']);
});

for (const failure of ['unknown_window', 'archive_not_ready']) test(`real continuation ${failure} preserves original bytes and cleans its temporary file`, async t => {
  const h = await live(t); h.seed(1000);
  const job = h.start('session', async () => {
    if (failure === 'unknown_window') {
      assert.equal(h.ctx.manager.prepareRemove('one').ok, true);
      assert.equal(h.ctx.manager.remove('one'), true);
    } else h.archive.ready = false;
  });
  fs.writeFileSync(job.filePath, 'original');
  const result = await job.run();
  assert.equal(result.error.code, failure);
  assert.equal(fs.readFileSync(job.filePath, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(h.home), ['session.jsonl']);
});
