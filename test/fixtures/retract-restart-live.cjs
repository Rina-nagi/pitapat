'use strict';

const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { boot, normalizeAgent, EventEmitter, PassThrough, flushEventLoop } = require('../routes-helpers.cjs');
const { dailyBackupName } = require('../../src/lib/db-backup');

const root = process.argv[2];
const dbPath = path.join(root, 'server', 'data', 'mousecrew.db');

test('real backend handles a retract before stopping', async t => {
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), { dbPath }, raw);
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const chat = await call('POST', '/api/agent/local/chat', { message: 'restart-secret' });
  if (chat.status !== 200) throw new Error(`chat ${chat.status}`);
  const session = path.join(root, 'session.jsonl');
  fs.writeFileSync(session, `${JSON.stringify({ type: 'session', id: 'restart-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'restart-session', sessionFile: session, isStreaming: false } })}\n`);
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'restart-secret');
  const backup = dailyBackupName(dbPath, new Date('2026-01-01T00:00:00Z'));
  ctx.store.db.prepare('VACUUM INTO ?').run(backup);
  const request = call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  const runtime = ctx.manager.runtime('local');
  for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  if (!runtime.retractionActive()) throw new Error('retraction did not start');
  proc.emit('close', 0);
  const response = await request;
  process.send({ status: response.status, backup });
  await new Promise(() => {});
});
