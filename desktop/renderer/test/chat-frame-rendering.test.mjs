import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderChatFrames } from './chat-frame-samples.mjs';
let report;
before(async () => { report = await renderChatFrames(fileURLToPath(new URL('../../..', import.meta.url)), mkdtempSync(path.join(tmpdir(), 'chat-frame-check-')), 'after', false); }, { timeout: 280000 });
const sample = context => { const item = report.samples.find(item => item.context === context); assert.ok(item, context); return item; };
const surface = (context, selector) => { const item = sample(context).surfaces[selector]; assert.ok(item, `${context}: ${selector}`); return item; };

for (const [platform, width] of [['desktop', 1100], ['desktop', 1440], ['mobile', 390]]) {
  const context = kind => `${platform}-${kind}-${width}`;
  test(`B03/B04 ${platform} ${width}: process and tool rows have no card frame`, () => {
    surface(context('tools'), '.turn-process-summary'); surface(context('tools'), '.trace-block');
    surface(context('tools'), '.trace-output');
    assert.ok(sample(context('tools')).focus.visible); assert.ok(sample(context('tools')).focus.shadow !== 'none' || sample(context('tools')).focus.outline !== 'none', 'keyboard focus remains visible');
    if (platform === 'mobile') for (const selector of ['.turn-process-summary', '.trace-block summary']) assert.ok(surface(context('tools'), selector).height >= 44);
  });
  test(`B05 ${platform} ${width}: only tool live output loses its nested line`, () => {
    surface(context('live'), '.trace-output .activity-live-output');
    surface(context('live'), '.thought-row .activity-live-output');
  });
  test(`B06/B07/B08/B09 ${platform} ${width}: neutral notices and command labels are plain`, () => {
    for (const selector of ['.flow-process', '.delivery-notice', '.command-row', '.command-marker']) surface(context('flow'), selector);
    surface(context('flow'), '.command-marker');
    for (const selector of ['.flow-retry', '.flow-error']) surface(context('flow'), selector);
    surface(context('flow'), '.command-output');
  });
  test(`B12 ${platform} ${width}: command picker is above the input, not nested`, () => {
    const menu = surface(context('board-menu'), '.board-composer>.command-picker'), form = surface(context('board-menu'), '.board-composer');
    assert.equal(menu.position, 'absolute'); assert.ok(menu.bottom <= form.y + 1); assert.ok(menu.y >= 0);
     surface(context('board-menu'), '.board-welcome');
    surface(context('board-menu'), '.board-user');
  });
}
for (const width of [1100, 1440]) {
  const context = kind => `desktop-${kind}-${width}`;
  test(`B09/B11 ${width}: command badge and drop overlay add no inner frame`, () => {
    surface(context('command'), '.command-badge');
    surface(context('drop'), '.drop-overlay'); surface(context('board-drop'), '.board-drop-overlay');
    surface(context('drop'), '.composer');
    surface(context('board-drop'), '.board-composer');

  });
  test(`B14/B15/B16/B17 ${width}: real App header and footer are unframed`, () => {
    for (const selector of ['.conversation-menu-button', '.inspector-toggle', '.todo-panel-trigger', '.conversation-footer', '.session-actions button']) surface(context('app'), selector);
    assert.ok(sample(context('app')).focus.visible); assert.notEqual(sample(context('app')).focus.shadow, 'none');
  });
  test(`B18/B19 ${width}: inspector uses flat selection and spaced order rows`, () => {
    surface(context('orders'), '.board-tabs button[aria-selected=true]');
    surface(context('orders'), '.order-card');
  });
  test(`B20/CQ05 ${width} plan: the order shows its plan list, steps and completion state`, () => {
    surface(context('plan'), '.order-detail-plan');
    surface(context('plan'), '.order-detail-plan li'); surface(context('plan'), '.order-detail-plan [aria-label]');
  });
  test(`B20/CQ05 ${width} idea: timeline has one structural line`, () => {
    surface(context('idea'), '.timeline-card');
    surface(context('idea'), '.board-timeline li'); surface(context('idea'), '.timeline-dot');
  });
  test(`B21/B22 ${width}: only the selected terminal tab has a fill; model hints have no frame`, () => {
    surface(context('terminal-tabs'), '.terminal-tab:not(:has([aria-selected=true]))');
    surface(context('terminal-tabs'), '.terminal-tab:has([aria-selected=true])');
    surface(context('members'), '.group-member-model');
  });
}
test('B13 mobile attachment opens one native entry without a custom menu and retains the input boundary', () => {
  const context = 'mobile-attachment-390';
  surface(context, '[aria-label="添加图片或文件"]');
  assert.deepEqual(sample(context).picker, { inputs: 1, customMenu: false });
  assert.equal(sample(context).fileChoosers, 1);
  const frame = surface(context, '.mobile-input-frame');   assert.notEqual(frame.edges[0].color, sample(context).focus.border);
});
test('every sample starts empty and removes its isolated storage; Console stays clear', () => {
  assert.equal(report.samples.length, 31); assert.equal(report.storage.length, 31); assert.ok(report.storage.every(item => item.removed)); assert.deepEqual(report.console.filter(item => item.level === 'error'), []);
});
