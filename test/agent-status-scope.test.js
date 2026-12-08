const { assert, boot, fs, normalizeAgent, os, path, test } = require('./routes-helpers.cjs');

async function fixture(t) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-status-scope-'));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir }];
  const raw = Array.from({ length: 377 }, (_, i) => ({
    id: `window-${i}`, displayName: `Window ${i}`, workspace: 'desk',
    transport: 'local', runner: 'exec', workDir, exec: { command: 'never-start' },
    ...(i ? { side: { parent: 'window-0', parentThread: `Thread ${i}`,
      branch: `Branch ${i}`, collected: i >= 26 } } : {}),
  }));
  const h = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), {}, { workspaces, agents: raw });
  const reads = [], read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (typeof file === 'string' && path.dirname(file) === h.dir && /^session_window-\d+\.json$/.test(path.basename(file))) reads.push(path.basename(file));
    return read.call(this, file, ...args);
  });
  t.after(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(h.dir, { recursive: true, force: true });
  });
  return { ...h, reads };
}

test('status without scope answers like scope=active: no collected side, no disk read for one', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { call, ctx, reads } = await fixture(t);
  const plain = await call('GET', '/api/agents/status');
  assert.equal(plain.status, 200);
  assert.deepEqual(Object.keys(plain.body), Array.from({ length: 26 }, (_, i) => `window-${i}`));
  assert.equal(reads.some(file => Number(file.match(/\d+/)[0]) >= 26), false);
  reads.length = 0;
  const active = await call('GET', '/api/agents/status?scope=active');
  assert.equal(active.status, 200);
  assert.deepEqual(active.body, plain.body);
  assert.deepEqual(reads, ['session_window-0.json']);
  assert.ok(active.body['window-0'], 'a sleeping main window is included');
  assert.equal(ctx.manager.instances.size, 25);
});

test('single-window status reads only that window, including when collected', async t => {
  const { call, reads } = await fixture(t);
  for (const id of ['window-0', 'window-376']) {
    reads.length = 0;
    const one = await call('GET', `/api/agents/${id}/status`);
    assert.equal(one.status, 200);
    assert.equal(one.body.id, id);
    assert.deepEqual(reads, [`session_${id}.json`]);
  }
  reads.length = 0;
  assert.deepEqual(await call('GET', '/api/agents/missing/status'), { status: 404, body: { error: 'unknown agent' } });
  assert.deepEqual(reads, []);
});
