const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const GroupNames = require('../src/lib/GroupNames');
const { createGroupRouter } = require('../src/routes/group');

async function routeFixture(t, names, directory) {
  const app = express();
  app.use(express.json());
  app.use(createGroupRouter({
    hub: {}, dispatcher: {}, identity: {}, groupNames: names, attachmentDir: directory,
    manager: { list: () => [] }, requireToken: (req, res, next) => next(),
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, route, body) => {
    const response = await fetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
}

test('group display names persist, reset independently, and keep memory unchanged on write failure', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-group-names-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const names = new GroupNames(directory);

  assert.deepEqual(names.snapshot(), { app: null, home: null });
  assert.deepEqual(names.update('app', '  施工群  '), { app: '施工群', home: null });
  assert.deepEqual(names.update('home', '家里'), { app: '施工群', home: '家里' });
  assert.deepEqual(new GroupNames(directory).snapshot(), { app: '施工群', home: '家里' });
  assert.deepEqual(names.update('app', ''), { app: null, home: '家里' });
  assert.deepEqual(names.update('home', null), { app: null, home: null });

  names.update('app', '保留');
  const before = names.snapshot();
  names._save = () => { throw new Error('forced write failure'); };
  assert.throws(() => names.update('home', '不能留下'), /forced write failure/);
  assert.deepEqual(names.snapshot(), before);
});

test('group display name HTTP entry reads, writes, resets, validates, and reports write failure', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-group-name-route-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const names = new GroupNames(directory);
  const call = await routeFixture(t, names, directory);

  assert.deepEqual(await call('GET', '/api/group-names'), {
    status: 200, body: { app: null, home: null },
  });
  assert.deepEqual(await call('PUT', '/api/group-names', { group: 'app', name: '  新工单群  ' }), {
    status: 200, body: { app: '新工单群', home: null },
  });
  assert.deepEqual(await call('PUT', '/api/group-names', { group: 'home', name: '新家群' }), {
    status: 200, body: { app: '新工单群', home: '新家群' },
  });
  assert.deepEqual(new GroupNames(directory).snapshot(), { app: '新工单群', home: '新家群' });
  assert.deepEqual(await call('PUT', '/api/group-names', { group: 'app', name: null }), {
    status: 200, body: { app: null, home: '新家群' },
  });

  for (const body of [
    { group: 'other', name: 'x' },
    { group: 'app', name: 3 },
    { group: 'app', name: 'x'.repeat(61) },
  ]) {
    assert.equal((await call('PUT', '/api/group-names', body)).status, 400);
  }

  const before = names.snapshot();
  names._save = () => { throw new Error('forced route failure'); };
  assert.equal((await call('PUT', '/api/group-names', { group: 'home', name: '不落盘' })).status, 500);
  assert.deepEqual(names.snapshot(), before);
});
