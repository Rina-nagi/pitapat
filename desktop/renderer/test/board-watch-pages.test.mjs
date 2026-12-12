import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, failOnConsoleErrors, load, mount, settle } from './dom-harness.mjs';

failOnConsoleErrors();
const BoardWatches = load('board/BoardWatches.jsx');
const head = '/api/thread-watches?ended=1&limit=20';
const row = i => ({ id: 100 + i, thread: `watch-${i}`, owner: 'demo', waiting_for: '示例', state: 'done', fire_at: `2026-01-${String(21 - i).padStart(2, '0')}T00:00:00.000Z`, ended_at: `2026-01-${String(21 - i).padStart(2, '0')}T01:00:00.000Z` });

for (const malformed of [true, false]) test(`watches ${malformed ? 'malformed head preserves' : 'valid replacement expires'} an in-flight tail`, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let refreshed = false, release;
  const api = path => {
    if (path === '/api/thread-watches?open=1') return Promise.resolve([]);
    if (path === head) return Promise.resolve(refreshed && malformed ? {} : { watches: Array.from({ length: 20 }, (_, i) => row(i)), nextCursor: refreshed ? 'fresh-cursor' : 'previous-cursor' });
    if (path === `${head}&cursor=previous-cursor`) return new Promise(resolve => { release = () => resolve({ watches: [row(20)], nextCursor: null }); });
    if (path === `${head}&cursor=fresh-cursor`) return Promise.resolve({ watches: [row(20)], nextCursor: null });
    if (path.startsWith('/api/threads?space=private&')) return Promise.resolve({ threads: [] });
    throw Error(`unexpected path ${path}`);
  };
  const view = await mount(React.createElement(BoardWatches, { api, recipients: [] }));
  t.after(view.unmount);
  const names = () => all(view.container, 'tbody strong').map(node => node.textContent);
  await settle();
  assert.equal(names().length, 20);
  await click(button(view.container, '再看 20 条'));
  assert.equal(typeof release, 'function');
  refreshed = true;
  await act(async () => t.mock.timers.tick(10000));
  await settle();
  if (malformed) assert.match(view.container.textContent, /盯梢列表读不到/);
  else assert.doesNotMatch(view.container.textContent, /盯梢列表读不到/);
  assert.equal(names().length, 20);
  await act(async () => release());
  await settle();
  if (!malformed) {
    assert.equal(names().length, 20);
    assert.equal(names().includes('watch-20'), false);
    assert.ok(button(view.container, '再看 20 条'));
    await click(button(view.container, '再看 20 条'));
    await settle();
  }
  assert.equal(names().length, 21, 'a malformed head cannot force the user to request the same valid tail again');
  assert.equal(names().includes('watch-20'), true);
  assert.equal(button(view.container, '再看 20 条'), undefined);
});
