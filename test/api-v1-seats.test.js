const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeAgent } = require('../src/config');
const { bootV1, pair } = require('./api-v1-fixture.cjs');

test('v1 批量和单个 seat 只摘三个私有字段；内部回包不受影响', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'api-v1-seats-'));
  const rows = [
    { id: 'claude-seat', runner: 'claude', claudeHome: path.join(directory, 'claude-account') },
    { id: 'pi-seat', runner: 'pi', pi: { provider: 'fixture', model: 'fixture-model', sessionDir: path.join(directory, 'pi-sessions') } },
    { id: 'kiro-seat', runner: 'acp', acp: { provider: 'kiro', model: 'fixture-kiro-model' } },
  ].map(row => ({ ...row, transport: 'local', workDir: directory }));
  const h = await bootV1(t, rows.map(row => normalizeAgent(row)), {}, rows,
    { pi: { modelContextWindow: async () => 100000 } });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const phone = await pair(h);
  const call = route => h.call('GET', route, undefined, { token: phone.token });
  assert.deepEqual(await call('/api/agents/seats'), { status: 403, body: { error: 'forbidden' } });
  const inside = await h.call('GET', '/api/agents/seats');
  assert.equal(inside.status, 200);
  assert.equal(inside.body['claude-seat'].claudeHome, rows[0].claudeHome);
  assert.equal(inside.body['claude-seat'].claudeHomeExplicit, true);
  assert.equal(inside.body['pi-seat'].pi.sessionDir, rows[1].pi.sessionDir);
  assert.deepEqual(inside.body['kiro-seat'].acp, { provider: 'kiro', model: 'fixture-kiro-model' });
  const expected = structuredClone(inside.body);
  delete expected['claude-seat'].claudeHome;
  delete expected['claude-seat'].claudeHomeExplicit;
  delete expected['pi-seat'].pi.sessionDir;
  assert.deepEqual(await call('/api/v1/agents/seats'), { status: 200, body: expected });
  for (const row of rows) {
    assert.deepEqual(await call(`/api/v1/agents/${row.id}/seat`), { status: 200, body: expected[row.id] });
    assert.deepEqual(await h.call('GET', `/api/agents/${row.id}/seat`), { status: 200, body: inside.body[row.id] });
  }
  assert.deepEqual(await h.call('GET', '/api/agents/seats'), inside);
});

test('v1 按页读 seats 也摘三个私有字段；内部按页回包不受影响', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'api-v1-seats-paged-'));
  const rows = [
    { id: 'claude-seat', runner: 'claude', claudeHome: path.join(directory, 'claude-account') },
    { id: 'pi-seat', runner: 'pi', pi: { provider: 'fixture', model: 'fixture-model', sessionDir: path.join(directory, 'pi-sessions') } },
    { id: 'kiro-seat', runner: 'acp', acp: { provider: 'kiro', model: 'fixture-kiro-model' } },
  ].map(row => ({ ...row, transport: 'local', workDir: directory }));
  const h = await bootV1(t, rows.map(row => normalizeAgent(row)), {}, rows,
    { pi: { modelContextWindow: async () => 100000 } });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const phone = await pair(h);
  const call = route => h.call('GET', route, undefined, { token: phone.token });
  assert.deepEqual(await call('/api/agents/seats?limit=1'), { status: 403, body: { error: 'forbidden' } });
  const inside = await h.call('GET', '/api/agents/seats?limit=1');
  assert.equal(inside.body.seats[0].claudeHome, rows[0].claudeHome);
  const next = await h.call('GET', `/api/agents/seats?limit=1&cursor=${inside.body.nextCursor}`);
  assert.deepEqual(next.body.seats[0].acp, { provider: 'kiro', model: 'fixture-kiro-model' });
  const last = await h.call('GET', `/api/agents/seats?limit=1&cursor=${next.body.nextCursor}`);
  assert.equal(last.body.seats[0].pi.sessionDir, rows[1].pi.sessionDir);
  const expected = structuredClone(inside.body);
  delete expected.seats[0].claudeHome;
  delete expected.seats[0].claudeHomeExplicit;
  assert.deepEqual(await call('/api/v1/agents/seats?limit=1'), { status: 200, body: expected });
  assert.deepEqual(await call(`/api/v1/agents/seats?limit=1&cursor=${inside.body.nextCursor}`), { status: 200, body: next.body });
  const expectedLast = structuredClone(last.body);
  delete expectedLast.seats[0].pi.sessionDir;
  assert.deepEqual(await call(`/api/v1/agents/seats?limit=1&cursor=${next.body.nextCursor}`), { status: 200, body: expectedLast });
});
