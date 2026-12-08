import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderSidebarSamples } from './sidebar-samples.mjs';

test('real App sidebar names, controls and auxiliary text fit both desktop sizes and mobile login banner', { timeout: 180000 }, async t => {
  const output = mkdtempSync(path.join(tmpdir(), 'mou364-render-check-'));
  const report = await renderSidebarSamples(fileURLToPath(new URL('../../..', import.meta.url)), output, 'after', false);
  assert.equal(report.error, undefined); assert.deepEqual(report.errors, []);
  assert.equal(report.samples.length, 40); assert.equal(report.layouts.length, 40);
  assert.equal(report.groups.length, 8, 'desktop hover/focus and phone folded/expanded scenes were checked');
  for (const width of [1440, 1200]) await t.test(`${width}: all sidebar content and inspector stay visible`, () => {
    const layout = report.layouts.find(item => item.context === `desktop-${width}-sidebar-inspector`);
     assert.equal(layout.inspectorOpen, true);
    assert.equal(layout.heading.text, '清晨窗边安静读书样张');
    assert.equal(layout.rows.length, 3); assert.equal(layout.tabs.length, 3); assert.ok(layout.tabs.find(tab => tab.text.startsWith('group')).dot);
    assert.equal(layout.pairs.filter(pair => pair.kind === 'workspace').length, 2);
    assert.ok(layout.pairs.some(pair => pair.kind === 'bottom'));
    assert.ok(layout.sizes.some(item => item.selector === 'empty-workspace'));
    assert.ok(layout.sizes.some(item => item.selector === 'ui-field-control board-filter'));
    assert.ok(layout.sizes.some(item => item.selector === 'ui-field-control '));
    assert.equal(layout.ordersHeading, false, 'Orders title and count are removed');
    assert.equal(layout.ordersSearchFirst, true, 'Orders search is the first row');
    assert.equal(layout.sizes.filter(item => item.selector === 'window-side-thread').length, 2);
  });
  await t.test('sidebar spacing follows the theme at normal and short heights', () => {
    for (const suffix of ['', '-short']) {
      const layout = report.layouts.find(item => item.context === `desktop-1200-sidebar-inspector${suffix}`);
      const group = report.layouts.find(item => item.context === `desktop-1200-group-unread${suffix}`);
      for (const scene of [layout, group]) {
        assert.equal(scene.viewportHeight, suffix ? 760 : 1120); assert.equal(scene.short, !!suffix);
        assert.ok(scene.spacing.length > 0);
        for (const item of scene.spacing) assert.ok(Math.abs(item.actual - item.expected) < .5, JSON.stringify(item));
      }
      for (const selector of ['.identity', '.tabs', '.workspace', '.workspace-heading']) assert.ok(layout.spacing.some(item => item.selector === selector));
      assert.ok(group.spacing.filter(item => item.selector === '.session' && item.property === 'height').length >= 2);
    }
  });
  await t.test('rendered contrast covers every required role on actual ancestor backgrounds', () => {
    assert.equal(report.contrasts.length, 40);
    for (const width of [1440, 1200]) {
      const roles = report.contrasts.find(item => item.context === `desktop-${width}-sidebar-inspector`).contrasts.map(item => item.role);
      for (const role of ['workspace-empty', 'thread', 'collected', 'approval']) assert.ok(roles.includes(role), `${width}: ${role}`);
      assert.ok(report.contrasts.find(item => item.context === `desktop-${width}-sidebar-status-hover`).contrasts.some(item => item.role === 'tooltip'), 'visible status tooltip contrast is measured');
      for (const role of ['file-empty', 'browser-empty']) assert.ok(report.contrasts.find(item => item.context === `desktop-${width}-${role}`).contrasts.filter(item => item.role === role).length >= 2);
      assert.ok(report.contrasts.find(item => item.context === `desktop-${width}-login-expiry`).contrasts.filter(item => item.role === 'expiry').length >= 3);
    }
    assert.ok(report.contrasts.find(item => item.context === 'mobile-390-login-expiry').contrasts.filter(item => item.role === 'expiry').length >= 3);
    for (const scene of report.contrasts) for (const item of scene.contrasts) assert.ok(item.ratio >= 4.5, `${scene.context} ${item.role}: ${item.ratio}`);
  });
  await t.test('real small elements retain auxiliary size in inspector detail, empty pages and mobile banner', () => {
    for (const width of [1440, 1200]) {
      assert.ok(report.layouts.find(item => item.context === `desktop-${width}-inspector-detail`).sizes.some(item => item.selector === 'order-detail-meta' && item.text.includes('SAMPLE-001')));
      for (const name of ['file-empty', 'browser-empty', 'device-logs']) assert.ok(report.layouts.find(item => item.context === `desktop-${width}-${name}`).sizes.length >= 2);
    }
    const mobile = report.layouts.find(item => item.context === 'mobile-390-login-expiry');
    assert.equal(mobile.sizes.length, 3); assert.ok(mobile.sizes.some(item => item.selector === 'login-expiry-help'));
  });
});
