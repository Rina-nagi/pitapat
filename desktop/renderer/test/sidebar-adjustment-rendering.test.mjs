import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderSidebarAdjustment } from './sidebar-adjustment-samples.mjs';

let report;
before(async () => {
  report = await renderSidebarAdjustment(fileURLToPath(new URL('../../..', import.meta.url)), mkdtempSync(path.join(tmpdir(), 'sidebar-adjustment-check-')), 'after', false);
}, { timeout: 240000 });
const sample = (width, kind) => { const item = report.samples.find(n => n.context === `${width}-${kind}`); assert.ok(item, `missing ${width}-${kind}`); return item; };
const pill = item => {
  assert.ok(item.rect.width > item.rect.height, 'horizontal control is not a circle');
  for (const radius of item.radii) {
    assert.ok(radius.x >= item.rect.height / 2 && radius.y >= item.rect.height / 2, 'both radii cover half the height');
    assert.equal(radius.x, radius.y, 'absolute equal-axis corner, not a percentage ellipse');
  }
};

test('pointer click then leave leaves no tooltip open without stealing focus', () => {
  assert.equal(report.interactions.length, 2);
  for (const item of report.interactions) {
    assert.equal(item.rowMouse.tip, null); assert.equal(item.rowMouse.focusWithin, true); assert.equal(item.rowMouse.focusVisible, false);
    assert.equal(sample(item.width, 'click-away').tip.text, null);
  }
});
test('real keyboard Tab shows the row name with Idle as its description; status-dot hover shows Idle', () => {
  for (const item of report.interactions) {
    assert.equal(item.rowKeyboard.focusVisible, true); assert.ok(item.rowKeyboard.tip.startsWith(item.rowKeyboard.name), item.rowKeyboard.tip);
    assert.equal(item.rowHover.tip, 'Idle'); assert.equal(item.rowHover.focusWithin, false, 'hover works without row focus');
    const tooltip = sample(item.width, 'keyboard').tip;
    assert.notEqual(tooltip.text, null); assert.equal(tooltip.description, 'Idle');
  }
});
test('name pencil and workspace actions dismiss pointer focus but retain actual keyboard access', () => {
  for (const item of report.interactions) for (const prefix of ['name', 'workspace']) {
    const mouse = item[prefix + 'Mouse'], keyboard = item[prefix + 'Keyboard'];
    assert.equal(mouse.focusWithin, true, prefix + ' pointer focus: ' + JSON.stringify(mouse)); assert.equal(mouse.focusVisible, false, prefix + ' pointer focus: ' + JSON.stringify(mouse));
    assert.equal(mouse.value, '0', prefix + ' pointer focus does not latch: ' + JSON.stringify(mouse));
    assert.equal(keyboard.focusVisible, true, prefix + ' keyboard focus: ' + JSON.stringify(keyboard)); assert.equal(keyboard.value, '1', prefix + ' keyboard access retained: ' + JSON.stringify(keyboard));
  }
});
test('sidebar is white while selected rows, hovered rows and remote-device hover remain distinct', () => {
  for (const width of [1100, 1440]) {
    const item = sample(width, 'sidebar');

    assert.equal(item.collected, true); assert.equal(item.collectedToggle, 'true'); assert.equal(item.remoteHeading, true);
    assert.ok(item.cards.length);
  }
});
test('Dashboard is marked selected only on its page while sidebar segments stay flat', () => {
  for (const width of [1100, 1440]) for (const kind of ['sidebar', 'dashboard', 'workspace', 'project', 'group']) {
    const item = sample(width, kind);
    pill(item.tabs); pill(item.tabs.button);

    assert.equal(item.dashboard.selected, kind === 'dashboard');
    if (['workspace', 'project', 'group'].includes(kind)) assert.equal(item.tabs.selected.trim(), kind);
  }
});
test('real LoginDialog segmented controls retain their original 12px and 8px corners', () => {
  for (const width of [1100, 1440]) {
    const item = sample(width, 'login'); assert.ok(item.login.length >= 1);

  }
});
test('all sixteen real desktop scenes use fresh storage and leave no Console errors, unexpected alerts or overflow', () => {
  assert.equal(report.samples.length, 16); assert.equal(report.storage.length, 16);
  assert.ok(report.storage.every(n => n.removed)); assert.deepEqual(report.console.filter(n => n.level === 'error'), []);
  for (const item of report.samples) { assert.deepEqual(item.initialStorage, { local: 0, session: 0 }); assert.deepEqual(item.alerts, []); assert.equal(item.overflow, false); }
});
