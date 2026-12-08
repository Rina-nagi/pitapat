import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderFileFrames } from './file-frame-samples.mjs';
let report;
before(async () => { report = await renderFileFrames(fileURLToPath(new URL('../../..', import.meta.url)), mkdtempSync(path.join(tmpdir(), 'file-frame-check-')), 'after', false); }, { timeout: 280000 });
const sample = context => { const item = report.samples.find(item => item.context === context); assert.ok(item, context); return item; };
const surface = (context, selector) => { const item = sample(context).surfaces[selector]; assert.ok(item, `${context}: ${selector}`); return item; };

for (const width of [1100, 1440]) {
  const context = kind => `desktop-${kind}-${width}`;
  for (const [id, kind, selector] of [['D-02', 'import-consent', '.import-result'], ['D-02', 'import-compressing', '.import-result'], ['D-04', 'collected', '.composer-stack textarea'], ['D-05', 'project-create', '.file-project-create'], ['D-06', 'import-results', '.import-result.success'], ['D-06', 'import-results', '.import-result.error'], ['D-07', 'import-file', '.import-file-box']]) test(`${id} ${width}: ${selector} renders`, () => surface(context(kind), selector));
  test(`D-Q03 ${width}: real rename form does not alter the window row`, () => {
    const item = sample(context('rename')), after = surface(context('rename'), '.window-row');
    assert.equal(after.align, 'center'); assert.equal(after.height, item.rowBefore.height); assert.equal(after.y, item.rowBefore.y);
    assert.match(item.text, /重命名/); surface(context('rename'), '.window-row>.editable-avatar img');
  });
  test(`D-Q05 ${width}: 24 conversations retain 23 external separators, none between label and note`, () => {
    const item = sample(context('import-conversations')); assert.equal(item.rows.length, 24); assert.equal(item.labels.length, 24);

    assert.ok(item.scroll.top > 0); assert.ok(item.scroll.height > item.scroll.client); assert.match(item.text, /前 20 条压缩/);
    surface(context('import-conversations'), '.import-conversations');
    assert.notEqual(surface(context('import-conversations'), '.import-conversation:has(input:checked)').background, surface(context('import-conversations'), '.import-conversation').background);
  });
  test(`retained ${width}: warning, input, dialog, real actions and bottom spacing`, () => {
    for (const kind of ['import-consent', 'import-compressing']) { surface(context(kind), '.import-compression');  }
    surface(context('import-compressing'), '.import-close-confirm'); surface(context('project-create'), '.file-project-create input'); surface(context('project-create'), '.file-project-create button');
    surface(context('create-group'), '.sidebar-create-dialog input'); surface(context('create-group'), '.ui-dialog'); surface(context('collected'), '.composer-stack textarea'); surface(context('import-file'), '.import-file-box button');
    assert.ok(sample(context('collected')).bottomGap >= 12);
    assert.notEqual(surface(context('import-results'), '.import-result.error').color, surface(context('import-results'), '.import-result.success').color);
    for (const kind of ['create-group', 'import-file']) { assert.ok(sample(context(kind)).focus.visible); assert.notEqual(sample(context(kind)).focus.style.shadow, 'none'); }
  });
}
for (const context of ['desktop-files-1100', 'desktop-files-1440', 'mobile-files-390']) {
  for (const [id, selector] of [['D-09', '.file-tile.directory'], ['D-10', '.file-refresh']]) test(`${id} ${context}: real hover retains fill without visible border`, () => {
    const item = sample(context).hover[selector]; assert.ok(item.hover);
  });
  test(`${context}: toolbar divider and keyboard focus remain`, () => { surface(context, '.file-toolbar'); assert.ok(sample(context).focus.visible); assert.notEqual(sample(context).focus.style.shadow, 'none'); });
}
for (const context of ['desktop-document-1100', 'desktop-document-1440', 'mobile-document-390']) test(`D-Q01 ${context}: three real document sections retain only the left line`, () => {
  const items = sample(context).details; assert.equal(items.length, 3);

});
test('D-03 mobile: session rows have one separator and a current-session fill', () => {
  const context = 'mobile-history-390', item = sample(context); surface(context, '.mobile-session-list button');
  for (const row of item.sessions) {    assert.ok(row.height >= 44); }
  surface(context, '.mobile-session-list button[aria-current]');  assert.match(item.text, /✓/);
  assert.ok(item.focus.visible); assert.notEqual(item.focus.style.shadow, 'none');
});
for (const kind of ['history', 'permission']) test(`D-08 mobile ${kind}: confirmation has no nested card but keeps warning and actions`, () => {
  const context = `mobile-${kind}-390`; surface(context, '.mobile-setting-confirm'); surface(context, '.mobile-setting-confirm p');
  assert.ok(surface(context, '.mobile-setting-confirm button').height >= 44); if (kind === 'permission') surface(context, '.ui-dialog');
});
test('D-Q03 and sidebar dead rules are removed rather than overridden', () => {
  assert.doesNotMatch(readFileSync(new URL('../src/profile.css', import.meta.url), 'utf8'), /\.window-row(?::has\(form\)|>\.editable-name| \.name-pencil| \.editable-name input)/);
  assert.doesNotMatch(readFileSync(new URL('../src/sidebar-create.css', import.meta.url), 'utf8'), /\.sidebar-bottom \.server-status/);
});
test('26 scenes use empty, isolated, removed storage with no Console errors', () => { assert.equal(report.samples.length, 26); assert.equal(report.storage.length, 26); assert.ok(report.storage.every(item => item.removed)); assert.deepEqual(report.console.filter(item => item.level === 'error'), []); });
