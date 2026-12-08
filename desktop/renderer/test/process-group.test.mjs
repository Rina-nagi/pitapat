import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild'), { parseHTML } = require('linkedom');
const code = buildSync({ entryPoints: [fileURLToPath(new URL('../src/ProcessGroup.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'] }).outputFiles[0].text;

function mountedGroup(items, completed) {
  const slots = []; let cursor = 0;
  const hooks = { ...React, useRef: value => ({ current: value }), useLayoutEffect() {}, useEffect() {}, useState(initial) {
    const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
    return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
  } }, module = { exports: {} };
  new Function('require', 'module', 'exports', code)(name => name === 'react' ? hooks : require(name), module, module.exports);
  let tree;
  return {
    render() {
      cursor = 0;
      tree = module.exports.default({ items, completed, renderItem: (item, { summary }) => React.createElement('span', { key: item.id, [summary ? 'data-summary' : 'data-item']: item.id }, item.id) });
      return parseHTML(renderToStaticMarkup(React.createElement(React.Fragment, null, tree))).document;
    },
    toggle(value) { tree.props.children.props.onToggle({ currentTarget: { open: value } }); },
  };
}
const items = [
  { id: 'done', type: 'tool', status: 'done', startedAt: '2026-10-26T16:00:00Z', durationMs: 2000 },
  { id: 'error', type: 'tool', status: 'error', startedAt: '2026-10-26T16:00:02Z', durationMs: 5000 },
  { id: 'retry', type: 'flow', kind: 'retry', startedAt: '2026-10-26T16:00:07Z', durationMs: 1000 },
];
const ids = nodes => [...nodes].map(node => node.getAttribute('data-item')).sort();

test('completed process keeps failures and retries in one closed disclosure and expands each item once', () => {
  const group = mountedGroup(items, true);
  let doc = group.render();
  assert.equal(doc.querySelector('details').hasAttribute('open'), false);
  assert.equal(doc.querySelector('.turn-process-summary .trace-title').textContent, 'Used 2 tools');
  assert.ok(doc.querySelector('.turn-process-summary .process-rollup-mark[aria-hidden="true"] > svg'));
  assert.equal(doc.querySelector('.turn-process-chevron'), null);
  assert.equal(doc.querySelectorAll('.turn-critical-preview').length, 0);
  assert.equal(doc.querySelector('.turn-process-items'), null);
  group.toggle(true); doc = group.render();
  assert.equal(doc.querySelector('details').hasAttribute('open'), true);
  for (const item of items) assert.equal(doc.querySelectorAll(`[data-item=${item.id}]`).length, 1);
  group.toggle(false); doc = group.render();
  assert.equal(doc.querySelector('details').hasAttribute('open'), false);
  assert.equal(doc.querySelectorAll('.turn-critical-preview').length, 0);
  assert.equal(doc.querySelector('.turn-process-items'), null);
});

test('incomplete tools mount only when the disclosure is opened', () => {
  const group = mountedGroup([items[0], { ...items[1], id: 'incomplete', status: 'incomplete' }], true);
  const closed = group.render();
  assert.equal(closed.querySelector('details').hasAttribute('open'), false);
  assert.equal(closed.querySelector('.turn-process-items'), null);
  group.toggle(true);
  assert.deepEqual(ids(group.render().querySelectorAll('.turn-process-items [data-item]')), ['done', 'incomplete']);
});

for (const [entries, completed] of [[[items[1]], true], [items, false], [[{ ...items[0], status: 'running', name: 'Read' }], false]]) test(`single and unfinished process stay one closed row (${entries.length}, ${completed})`, () => {
  const group = mountedGroup(entries, completed);
  const doc = group.render();
  assert.equal(doc.querySelectorAll('.turn-process-group').length, 1);
  assert.equal(doc.querySelector('details').hasAttribute('open'), false);
  assert.equal(doc.querySelectorAll('.turn-critical-preview').length, 0);
  assert.equal(doc.querySelector('.turn-process-items'), null);
  group.toggle(true);
  assert.deepEqual(ids(group.render().querySelectorAll('[data-item]')), entries.map(item => item.id).sort());
  const expected = entries.findLast(item => item.status === 'running') || entries.at(-1);
  if (entries.filter(item => item.type === 'tool').length > 1 && !entries.some(item => item.status === 'running')) assert.match(doc.querySelector('.turn-process-summary').textContent, /Used 2 tools/);
  else assert.equal(doc.querySelector('[data-summary]').getAttribute('data-summary'), expected.id);
});
