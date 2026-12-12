import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, failOnConsoleErrors, load, mount, settle } from './dom-harness.mjs';
import { threadReads, wholeReads } from './thread-reads-fake.mjs';

failOnConsoleErrors();
const BoardUngrouped = load('board/BoardUngrouped.jsx');
const items = { lineCount: 0, strayProjects: [], orders: [] };
const row = (name, project = '', updated_at = '5000') => ({ name, project, updated_at, status: 'discussing', kind: 'main' });
const names = view => all(view.container, '.line-row-name strong').map(node => node.textContent);
const element = (api, rest = {}) => React.createElement(BoardUngrouped, { api, items, onOpenThread() {}, ...rest });
const poll = async t => { await act(async () => { t.mock.timers.tick(10000); }); await settle(); };

test('ungrouped renders 50 blank-project lines per page alongside unknown projects, sorts once and opens the chosen line', async t => {
  const rows = Array.from({ length: 120 }, (_, i) => row(`blank-${String(i).padStart(3, '0')}`, '', String(5000 - i)));
  rows.push(row('unknown', 'ghost', '5001'), row('registered', 'app'), row('archived-project', 'old'));
  const requests = [], opened = [];
  const api = async path => { requests.push(path); return threadReads({ threads: rows }, path); };
  const view = await mount(element(api, { items: { ...items, lineCount: 121, strayProjects: ['ghost'] }, onOpenThread: name => opened.push(name) }));
  t.after(view.unmount);
  await settle();
  assert.equal(names(view).length, 51);
  assert.equal(names(view)[0], 'unknown');
  assert.deepEqual(requests, ['/api/threads?unassigned=1&limit=50', '/api/threads?project=ghost&limit=50']);
  await click(button(view.container, '再看 50 条'));
  await settle();
  assert.equal(names(view).length, 101);
  await click(button(view.container, '再看 50 条'));
  await settle();
  assert.equal(names(view).length, 121);
  assert.equal(new Set(names(view)).size, 121);
  assert.equal(button(view.container, '再看 50 条'), undefined);
  assert.equal(names(view).includes('registered'), false);
  assert.equal(names(view).includes('archived-project'), false);
  assert.deepEqual(wholeReads(requests), []);
  assert.equal(requests.filter(path => path.includes('unassigned=1') && path.includes('cursor=')).length, 2);
  await click(all(view.container, '.line-row')[0]);
  assert.deepEqual(opened, ['unknown']);
});

test('ungrouped authoritative counts invalidate an in-flight page on attach, detach, new thread and archive', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const rows = [row('existing')], requests = [];
  let hold = false, release;
  const api = path => {
    requests.push(path);
    const page = threadReads({ threads: structuredClone(rows) }, path);
    if (hold) { hold = false; return new Promise(resolve => { release = () => resolve(page); }); }
    return Promise.resolve(page);
  };
  const view = await mount(element(api, { items: { ...items, lineCount: 1 } }));
  t.after(view.unmount);
  await settle();
  assert.deepEqual(names(view), ['existing']);
  for (const [change, expected, strayProjects] of [
    [() => { rows[0].project = 'ghost'; }, ['existing'], ['ghost']],
    [() => { rows[0].project = 'app'; }, [], []],
    [() => { rows[0].project = ''; }, ['existing'], []],
    [() => rows.push(row('new', '', '9999')), ['new', 'existing'], []],
    [() => { rows[1].archived_at = '2026-12-08'; }, ['existing'], []],
  ]) {
    hold = true;
    release = null;
    await poll(t);
    assert.equal(typeof release, 'function');
    change();
    await view.rerender(element(api, { items: { ...items, lineCount: expected.length, strayProjects } }));
    await settle();
    assert.deepEqual(names(view), expected);
    await act(async () => release());
    await settle();
    assert.deepEqual(names(view), expected, 'the whole stale page stays invalid after the membership change');
  }
  assert.deepEqual(wholeReads(requests), []);
  assert.ok(requests.includes('/api/threads?project=ghost&limit=50'));
  assert.ok(requests.every(path => path === '/api/threads?unassigned=1&limit=50' || path === '/api/threads?project=ghost&limit=50'));
});

test('a late unassigned first page cannot overwrite a newer ten-second poll on the same path', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let release, reads = 0;
  const requests = [];
  const api = path => {
    requests.push(path);
    reads++;
    if (reads === 2) return new Promise(resolve => { release = resolve; });
    return Promise.resolve({ threads: [row(reads === 1 ? 'initial' : 'latest')], nextCursor: null });
  };
  const view = await mount(element(api));
  t.after(view.unmount);
  await settle();
  assert.deepEqual(names(view), ['initial']);
  await poll(t);
  assert.equal(typeof release, 'function');
  await poll(t);
  assert.deepEqual(names(view), ['latest']);
  await act(async () => release({ threads: [row('late old page')], nextCursor: null }));
  await settle();
  assert.deepEqual(names(view), ['latest']);
  assert.deepEqual(requests, Array(3).fill('/api/threads?unassigned=1&limit=50'));
});

for (const outcome of ['refreshed', 'failed', 'malformed']) test(`ungrouped pending tail after a ${outcome} first-page poll`, async t => {
  const refreshed = outcome === 'refreshed';
  t.mock.timers.enable({ apis: ['setInterval'] });
  let rows = Array.from({ length: 51 }, (_, i) => row(`blank-${String(i).padStart(2, '0')}`, '', String(5000 - i)));
  let release, held = false, fail = false, failedHeads = 0;
  const api = path => {
    if (!path.includes('cursor=') && fail) {
      failedHeads++;
      return outcome === 'malformed' ? Promise.resolve({}) : Promise.reject(Error('head failed'));
    }
    const page = threadReads({ threads: rows }, path);
    if (path.includes('cursor=') && !held) {
      held = true;
      return new Promise(resolve => { release = () => resolve(page); });
    }
    return Promise.resolve(page);
  };
  const view = await mount(element(api, { items: { ...items, lineCount: 51 } }));
  t.after(view.unmount);
  await settle();
  assert.equal(names(view).length, 50);
  assert.equal(names(view)[0], 'blank-00');
  await click(button(view.container, '再看 50 条'));
  assert.equal(typeof release, 'function');
  if (refreshed) rows = [row('new', '', '9999'), ...rows.slice(1)];
  else fail = true;
  await poll(t);
  if (!refreshed) assert.equal(failedHeads, 1);
  const shown = names(view);
  assert.equal(shown.length, 50);
  assert.equal(shown[0], refreshed ? 'new' : 'blank-00');
  await act(async () => release());
  await settle();
  if (refreshed) {
    assert.deepEqual(names(view), shown, 'an expired tail cannot restore its old rows or replace the new cursor');
    assert.ok(button(view.container, '再看 50 条'));
    await click(button(view.container, '再看 50 条'));
    await settle();
    assert.equal(names(view).includes('blank-00'), false);
  }
  assert.equal(names(view).length, 51);
  assert.equal(new Set(names(view)).size, 51);
  assert.equal(button(view.container, '再看 50 条'), undefined);
});

test('leaving and returning to ungrouped invalidates an in-flight old page and reopens from the first page', async t => {
  let release, first = true;
  const requests = [];
  const api = path => {
    requests.push(path);
    if (first) { first = false; return new Promise(resolve => { release = resolve; }); }
    return Promise.resolve({ threads: [row('after return')], nextCursor: null });
  };
  const view = await mount(element(api));
  t.after(view.unmount);
  await settle();
  assert.equal(typeof release, 'function');
  await view.rerender(React.createElement('aside', null, 'other layer'));
  await view.rerender(element(api));
  await settle();
  assert.deepEqual(names(view), ['after return']);
  await act(async () => release({ threads: [row('before leaving')], nextCursor: 'old-tail' }));
  await settle();
  assert.deepEqual(names(view), ['after return']);
  assert.equal(button(view.container, '再看 50 条'), undefined);
  assert.deepEqual(requests, Array(2).fill('/api/threads?unassigned=1&limit=50'));
});
