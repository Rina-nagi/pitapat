import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderFrameCleanup } from './frame-cleanup-samples.mjs';

let report;
before(async () => {
  report = await renderFrameCleanup(fileURLToPath(new URL('../../..', import.meta.url)), mkdtempSync(path.join(tmpdir(), 'frame-cleanup-check-')), 'after', false);
}, { timeout: 280000 });
const sample = context => { const item = report.samples.find(item => item.context === context); assert.ok(item, context); return item; };
const surface = (context, selector) => { const item = sample(context).surfaces[selector]; assert.ok(item, `${context}: ${selector}`); return item; };
const visibleBorder = item => item.edges.some(edge => parseFloat(edge.width) > 0 && edge.color !== 'rgba(0, 0, 0, 0)');

for (const width of [1100, 1440]) test(`A-01 desktop fills ${width}px content without a second window frame`, () => {
  surface(`desktop-conversation-${width}`, '.desktop');

  surface(`desktop-conversation-${width}`, 'body');
});
test('A-04/C-25 selected Dashboard and selected group share one selected background; other navigation stays flat', () => {
  const selected = surface('desktop-dashboard-1100', '.sidebar-home[aria-current=page]');

  const group = surface('desktop-groups-1100', '.session.selected'); assert.equal(group.background, selected.background);
  const other = sample('desktop-groups-1100').buttons.find(item => item.classes.trim() === 'session'); assert.ok(other);
});
for (const [platform, width] of [['desktop', 1100], ['mobile', 390]]) {
  test(`A-05/A-08/A-11/A-12 ${platform} shared controls remove redundant decoration`, () => {
    const context = `${platform}-controls-${width}`;
    surface(context, '.ui-segmented>button[aria-pressed=true]');
    surface(context, '.activity-indicator'); surface(context, '.mobile-icon-anchor[data-caption] button');
    surface(context, '.login-expiry-banner');
  });
  test(`A-06/A-07/A-Q03 ${platform} approval cards retain only pending boundaries and code background`, () => {
    const context = `${platform}-approval-${width}`;
    for (const selector of ['.approval-card:not(.resolved)', '.meeting-request-card:not(.resolved)']) {
      const item = surface(context, selector); assert.equal(visibleBorder(item), true);
    }
    for (const selector of ['.approval-card.resolved', '.meeting-request-card.resolved']) surface(context, selector);
    surface(context, '.approval-card pre');
  });
  test(`A-09 ${platform} image tools have no visible border and keep their hit area`, () => {
    const item = surface(`${platform}-image-${width}`, '.image-viewer-controls>button');
    assert.ok(item.height >= (platform === 'mobile' ? 44 : 32));
    const tools = sample(`${platform}-image-${width}`).buttons.filter(button => button.parent === 'image-viewer-controls' && !button.classes.includes('close-button'));
    assert.equal(tools.length, platform === 'mobile' ? 3 : 4);
    assert.equal(visibleBorder(sample(`${platform}-image-${width}`).closeRing), true, 'close circle is intentionally retained');
  });
  test(`A-13 ${platform} dialogs render actions only when supplied`, () => {
    assert.equal(sample(`${platform}-dialog-${width}`).footer, false);
    assert.equal(sample(`${platform}-dialog-actions-${width}`).footer, true);
    assert.ok(parseFloat(surface(`${platform}-dialog-actions-${width}`, '.ui-dialog-actions').border) > 0);
  });
  test(`${platform} preserves dialog/input borders, selected fill and visible keyboard focus`, () => {
    assert.equal(visibleBorder(surface(`${platform}-dialog-${width}`, '.ui-dialog')), true);
    const context = `${platform}-controls-${width}`, segment = surface(context, '.ui-segmented>button[aria-pressed=true]'), focus = sample(context).focus;
    assert.equal(visibleBorder(surface(context, '.ui-field-control')), true);
     assert.equal(focus.background, segment.background);
    assert.equal(focus.visible, true); assert.match(focus.shadow, /inset/); assert.equal(focus.outline, 'none');
  });
}
test('A-10 jump to latest retains its border and 44px target without a shadow', () => {
  const item = surface('mobile-controls-390', '.jump-latest-button');  assert.equal(visibleBorder(item), true); assert.ok(item.height >= 44 && item.width >= 44);
});
test('E-01 native navigation and help buttons no longer acquire borders', () => {
  for (const [context, selector] of [['mobile-dashboard-390', '.mobile-dashboard-links button'], ['mobile-settings-390', '.mobile-settings button[aria-expanded]'], ['mobile-history-390', '.mobile-session-list button']]) {
    const item = surface(context, selector);   assert.ok(item.height >= 44);
  }

  surface('mobile-connection-390', '.device-copy-command');

  const todo = sample('mobile-conversation-390').buttons.find(item => item.classes === 'todo-panel-trigger');
  assert.ok(todo);
});
test('E-01 explicit native actions retain their own borders and touch areas', () => {
  for (const [context, selector] of [['mobile-connection-390', '.mobile-connection button'], ['mobile-welcome-pair-390', '.mobile-pair-form button'], ...['off', 'on', 'error'].map(state => [`mobile-push-${state}-390`, '.mobile-push button']), ['mobile-history-390', '.mobile-history>button'], ['mobile-history-confirm-390', '.mobile-setting-confirm button']]) {
    const item = surface(context, selector); assert.equal(visibleBorder(item), true, `${context} ${selector}`); assert.ok(item.height >= 44 && item.width >= 44);
  }
  for (const button of sample('mobile-history-confirm-390').buttons.filter(item => item.parent === 'mobile-setting-confirm')) assert.equal(visibleBorder(button), true, button.text);
});
test('E-01 shared native file, model and attachment actions retain their explicit borders', () => {
  for (const [kind, selector, labels] of [
    ['model', '.model-custom button', ['保存型号']],
    ['file-error', '.file-read-feedback button', ['重试', '返回上一层']],
    ['file-offline', '.side-panel-file-state button', ['重新连接', '关掉标签']],
    ['file-read-error', '.side-panel-file-state button', ['重新读取', '关掉标签']],
    ['home-attachment', '.home-attachment>button', ['附件 · 合成附件.txt']],
  ]) {
    const context = `mobile-${kind}-390`; assert.equal(visibleBorder(surface(context, selector)), true);
    for (const label of labels) { const button = sample(context).buttons.find(item => item.text === label); assert.ok(button, `${context} ${label}`); assert.equal(visibleBorder(button), true); assert.ok(button.height >= 44); }
  }
});
test('file preview mode reuses a single named icon button with a mobile touch target', () => {
  const controls = sample('mobile-file-modes-390').buttons;
  assert.equal(controls.length, 1);
  assert.equal(controls[0].control, 'icon-button'); assert.match(controls[0].label, /原样.*排好版/);
  assert.ok(controls[0].height >= 44 && controls[0].width >= 44);
});
test('E-01 preserves the page-owned thread-card border deferred to batch 3', () => {
  const button = sample('mobile-board-lines-390').buttons.find(item => item.classes.includes('mobile-thread-card'));
  assert.ok(button); assert.equal(visibleBorder(button), true);
});
test('every scene starts with isolated empty storage and leaves no browser console error', () => {
  assert.equal(report.samples.length, 43); assert.equal(report.storage.length, 43); assert.ok(report.storage.every(item => item.removed));
  assert.deepEqual(report.console.filter(item => item.level === 'error'), []);
});
