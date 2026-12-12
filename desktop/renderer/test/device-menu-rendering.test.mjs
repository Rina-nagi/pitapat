import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderDeviceMenu } from './device-menu-samples.mjs';
let report;
before(async () => {
  report = await renderDeviceMenu(fileURLToPath(new URL('../../..', import.meta.url)), mkdtempSync(path.join(tmpdir(), 'device-menu-check-')), 'after', false);
}, { timeout: 180000 });
for (const width of [1100, 1440]) test(`${width} real device menu opens the device page and its logs tab brings logs into view`, () => {
  const sample = kind => report.samples.find(item => item.context === `${width}-${kind}`);
  assert.equal(sample('menu-connected').triangle, false);
  assert.equal(sample('menu-disabled').summary, '2 台设备'); assert.equal(sample('menu-disabled').health, '1 台已断开');
  assert.equal(sample('sidebar').localHeader, false); assert.equal(sample('sidebar').localHidden, false);
  for (const kind of ['local-logs', 'remote-logs']) {
    const item = sample(kind); assert.ok(item.logHeading.top >= item.page.top && item.logHeading.bottom <= item.page.bottom);
    assert.match(item.logText, new RegExp(item.selected + ' 的日志')); assert.equal(item.transitions[0].localPage, false);
    assert.equal(item.transitions[0].focus, 'remote 连接菜单', 'switching devices from the connection menu hands focus to the menu button on the device now shown');
  }
});
test('each device menu scene uses fresh empty storage and removes it after capture', () => {
  assert.equal(report.samples.length, 10); assert.equal(report.storage.length, 10);
  assert.ok(report.storage.every(item => item.removed));
});
