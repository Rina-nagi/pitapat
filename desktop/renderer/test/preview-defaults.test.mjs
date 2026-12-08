import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { button, click, failOnConsoleErrors, load, mount, settled } from './dom-harness.mjs';

const h = React.createElement;
const FilePreview = load('FilePreview.jsx'), FileTabContent = load('FileTabContent.jsx');
failOnConsoleErrors();

const formatted = root => root.querySelector('article.document-markdown');
const raw = root => root.querySelector('.file-source');
const targetLine = root => root.querySelector('.file-source-line-target .file-line-number')?.textContent;
const htmlPreview = root => root.querySelector('.side-panel-html-preview');
async function show(element, t) { const view = await mount(element); t.after(view.unmount); await settled(); return view; }

for (const source of ['file', 'document']) test(`${source} Markdown opens formatted even with a line, then keeps an explicit raw choice`, async t => {
  const readingPosition = {};
  const props = source === 'file' ? { file: { name: 'notes.MD', type: 'text', content: '# Notes\nA paragraph' } } : { document: { name: 'notes.md', markdown: '# Notes\nA paragraph' } };
  const view = await show(h(FilePreview, { ...props, readingPosition, line: 2 }), t), mode = () => button(view.container, '原样（与排好版切换）');
  assert.ok(formatted(view.container)); assert.ok(!raw(view.container), 'no raw view');
  assert.equal(mode().getAttribute('aria-pressed'), 'false');
  await click(mode());
  assert.equal(readingPosition.formatted, false);
  assert.equal(targetLine(view.container), '2');
  await view.rerender(h(FilePreview, { ...props, readingPosition, line: 1, locateRequest: 2 }));
  assert.equal(mode().getAttribute('aria-pressed'), 'true');
  const reopened = await show(h(FilePreview, { ...props, readingPosition, line: 1 }), t);
  assert.ok(raw(reopened.container)); assert.ok(!formatted(reopened.container), 'no formatted view');
  await click(button(reopened.container, '原样（与排好版切换）'));
  assert.ok(formatted(reopened.container));
});

test('plain text still opens raw without a Markdown toggle', async t => {
  const view = await show(h(FilePreview, { file: { name: 'notes.txt', type: 'text', content: '# Plain text' } }), t);
  assert.ok(raw(view.container));
  assert.ok(!view.container.querySelector('.file-preview-mode'), 'no Markdown toggle');
});

test('HTML with a line first uses the existing preview, one toggle locates raw and the choice survives reopening', async t => {
  const tab = { deviceId: 'device', location: 'disk', path: 'tmp/page.html', key: 'page', name: 'page.html', line: 2, requestId: 1 };
  const readingPosition = {}, calls = [], previews = [];
  const client = { revision: () => 1, fileService: {
    file: async (...args) => { calls.push(args.slice(0, 2)); return { name: 'page.html', type: 'text', content: '<h1>Title</h1>\n<p>Paragraph</p>' }; },
    preview: async (...args) => { previews.push(args.slice(0, 2)); return { url: 'http://127.0.0.1:42001/preview/page' }; },
  }, projectService: {} };
  const props = { tab, client, connected: true, capabilities: ['files-anywhere', 'file-preview'], readingPosition, onClose() {}, onPersistable() {} };
  const view = await show(h(FileTabContent, props), t), mode = root => button(root, '原样（与网页切换）');
  assert.ok(htmlPreview(view.container)); assert.deepEqual(previews, [['disk', 'tmp/page.html']]);
  assert.equal(mode(view.container).getAttribute('aria-pressed'), 'false');
  await click(mode(view.container)); await settled();
  assert.equal(readingPosition.htmlMode, 'raw');
  assert.ok(!htmlPreview(view.container), 'no HTML preview'); assert.equal(targetLine(view.container), '2');
  assert.deepEqual(calls, [['disk', 'tmp/page.html']]);
  const reopened = await show(h(FileTabContent, { ...props, tab: { ...tab, requestId: 2 } }), t);
  assert.equal(mode(reopened.container).getAttribute('aria-pressed'), 'true');
  assert.ok(raw(reopened.container)); assert.ok(!htmlPreview(reopened.container), 'no HTML preview');
  await click(mode(reopened.container));
  assert.ok(htmlPreview(reopened.container));
});

for (const surface of ['mobile', 'desktop']) test(`${surface} Markdown format choice after switching files and back follows the original page lifetime`, async t => {
  const tab = name => ({ deviceId: 'device', location: 'disk', path: `tmp/${name}`, key: name, name });
  const client = { revision: () => 1, fileService: { file: async (location, path) => ({ name: path.slice(4), type: 'text', content: `# ${path}` }) }, projectService: {} };
  const positions = { 'a.md': {}, 'b.md': {} };
  const props = name => ({ tab: tab(name), client, connected: true, capabilities: ['files-anywhere'], onClose() {}, onPersistable() {}, ...(surface === 'mobile' ? { toolbar: false } : { readingPosition: positions[name] }) });
  const mode = root => button(root, '原样（与排好版切换）');
  const view = await show(h(FileTabContent, props('a.md')), t);
  await click(mode(view.container)); await settled();
  assert.ok(raw(view.container));
  await view.rerender(h(FileTabContent, props('b.md'))); await settled();
  assert.ok(formatted(view.container));
  await view.rerender(h(FileTabContent, props('a.md'))); await settled();
  if (surface === 'mobile') assert.ok(formatted(view.container), 'mobile returns to the formatted default');
  else assert.ok(raw(view.container), 'desktop keeps the choice in its reading position');
  if (surface === 'mobile') { await click(mode(view.container)); await settled(); }
  assert.ok(raw(view.container));
  await view.rerender(h(FileTabContent, { ...props('a.md'), tab: { ...tab('a.md'), requestId: 2 } })); await settled();
  if (surface === 'mobile') assert.ok(formatted(view.container), 'mobile reopening the same file starts formatted');
  else assert.ok(raw(view.container), 'desktop reopening the same file keeps the choice');
});
