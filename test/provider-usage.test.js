const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { boot, normalizeAgent } = require('./routes-helpers.cjs');

const providerWindows = require('../src/lib/ProviderUsage');

test('provider usage pages through every seat past the first page and finds collected Pi side windows too', async (t) => {
  const workspaces = [{ id: 'w1', workDir: os.tmpdir() }];
  const rows = Array.from({ length: 205 }, (_, at) => ({
    id: `t-${String(at).padStart(3, '0')}`, displayName: `T${at}`, transport: 'terminal', terminal: { adapter: 'none' },
  }));
  const pi = (id, provider, side) => ({ id, displayName: id, transport: 'local', runner: 'pi', workDir: os.tmpdir(),
    pi: { provider, model: 'm' }, ...(side ? { side } : {}) });
  rows.push(
    pi('a-ordinary', 'target'),
    pi('a-other', 'other'),
    { id: 'a-claude', displayName: 'a-claude', transport: 'local', runner: 'claude', workDir: os.tmpdir() },
    pi('zz-collected', 'target', { parent: 't-000', parentThread: '主线', branch: '分支', collected: true }),
  );
  for (const row of rows) row.workspace = 'w1';
  const { call } = await boot(t, rows.map(row => normalizeAgent(row, workspaces)), {}, { agents: rows, workspaces },
    { pi: { modelContextWindow: async () => null } });
  const routes = [];
  const request = async (route) => {
    routes.push(route);
    const read = await call('GET', route);
    assert.equal(read.status, 200);
    return read.body;
  };

  assert.deepEqual(await providerWindows(request, 'target'), [
    { id: 'a-ordinary', name: 'a-ordinary' },
    { id: 'zz-collected', name: 'zz-collected' },
  ]);
  assert.equal(routes.length, 2, '209 windows take two pages of 200');
});
