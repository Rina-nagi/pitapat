'use strict';

const { assert, boot, fs, normalizeAgent, os, path, test } = require('./routes-helpers.cjs');
const roundBoundary = require('../src/lib/round-boundary');

test('a new pi session can record its boundary before the session file exists', () => {
  const runtime = {
    cfg: { transport: 'local', runner: 'pi' }, sessionId: 'new-session',
    currentSessionFile: () => null, currentSessionHasContent: () => false,
  };
  assert.deepEqual(roundBoundary.capture(runtime), {
    runner: 'pi', sessionId: 'new-session', boundary: { sessionId: 'new-session', entryId: null },
  });
  runtime.currentSessionHasContent = () => true;
  assert.throws(() => roundBoundary.capture(runtime), { code: 'session_missing' });
});

test('a new direct message records its boundary when the real chat entry starts it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-retract-boundary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: root }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  const runtime = ctx.manager.runtime('local');
  runtime.send = async (_message, options) => {
    const session = runtime.ensureLocalSession();
    options.onStart(session);
    return { text: '', localSessionId: session };
  };
  const response = await call('POST', '/api/agent/local/chat', { message: 'first message' });
  assert.equal(response.status, 200);
  const row = ctx.store.msg.all.all('dm-local').find(item => item.role === 'user');
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.localSessionId, runtime.localSessionId);
  assert.deepEqual(metadata.retractBoundary, { runner: 'claude', boundary: { uuid: null }, sessionId: null });
});
