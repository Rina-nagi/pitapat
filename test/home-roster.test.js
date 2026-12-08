const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const homeRoster = require('../src/lib/homeRoster');
const { createRosterRouter } = require('../src/routes/roster');

function windowList() {
  return [
    { id: 'w-main', transport: 'local', displayName: '梅',
      homeIdentity: { id: 'fixture-mouse', aliases: ['梅'] },
      workspaceIdentity: { id: 'fixture-mouse', aliases: ['梅'] } },
    { id: 'w-side', transport: 'local', displayName: '梅 · 壳子 · 13 界面对齐',
      homeIdentity: { id: 'fixture-mouse-s12345678', aliases: ['梅 · 壳子 · 13 界面对齐'] },
      workspaceIdentity: { id: 'fixture-mouse', aliases: ['梅'] },
      side: { parent: 'w-main', branch: '梅 · 壳子 · 13', parentThread: '壳子 · 13 界面对齐', collected: false } },
    { id: 'w-collected', transport: 'local', displayName: '梅 · 壳子 · 8 收起的线',
      homeIdentity: { id: 'fixture-mouse-s87654321', aliases: [] },
      workspaceIdentity: { id: 'fixture-mouse', aliases: ['梅'] },
      side: { parent: 'w-main', branch: '梅 · 壳子 · 8', parentThread: '壳子 · 8', collected: true } },
    { id: 'w-no-identity', transport: 'local', displayName: 'Frontend' },
    { id: 'w-terminal', transport: 'terminal', displayName: 'Companion',
      homeIdentity: { id: 'companion-x', aliases: [] } },
  ];
}

test('homeRoster lists every claimed local window — collected sides included — with the roster shape', () => {
  const roster = homeRoster(windowList());
  assert.equal(roster.length, 3, 'no-identity and non-local windows stay out');
  assert.deepEqual(roster[0], {
    id: 'fixture-mouse', name: '梅', kind: 'main', mouse: 'fixture-mouse',
    thread: null, collected: false, window: 'w-main',
    mouseName: 'fixture-mouse', mouseAliases: ['梅'],
  });
  assert.deepEqual(roster[1], {
    id: 'fixture-mouse-s12345678', name: '梅 · 壳子 · 13 界面对齐', kind: 'side',
    mouse: 'fixture-mouse', thread: '壳子 · 13 界面对齐', collected: false, window: 'w-side',
    mouseName: 'fixture-mouse', mouseAliases: ['梅'],
  });
  assert.deepEqual(roster[2], {
    id: 'fixture-mouse-s87654321', name: '梅 · 壳子 · 8 收起的线', kind: 'side',
    mouse: 'fixture-mouse', thread: '壳子 · 8', collected: true, window: 'w-collected',
    mouseName: 'fixture-mouse', mouseAliases: ['梅'],
  });
});

test('a side window keeps its workspace mouse after the main window is gone', () => {
  const [entry] = homeRoster([
    { id: 'w-orphan', transport: 'local', displayName: '孤副窗',
      homeIdentity: { id: 'other-sabcdef01', aliases: [] },
      workspaceIdentity: { id: 'other', aliases: ['鼠'] },
      side: { branch: 'b', parentThread: '线', collected: false } },
  ]);
  assert.equal(entry.mouse, 'other');
  assert.equal(entry.id, 'other-sabcdef01', 'the window delivery address stays unchanged');
});

test('GET /api/roster recomputes, leaves out collected sides, and returns each entry with its window id', async t => {
  const manager = { list: () => windowList() };
  const app = express();
  app.use(createRosterRouter({ manager }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/roster`);
  assert.equal(response.status, 200);
  const { roster } = await response.json();
  assert.deepEqual(roster.map(entry => entry.window), ['w-main', 'w-side']);
});
