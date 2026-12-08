import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderSidebarBottom, sidebarBottomScenes } from './sidebar-bottom-samples.mjs';

const output = mkdtempSync(path.join(tmpdir(), 'sidebar-bottom-measurements-'));
let reports;
before(async () => { reports = await renderSidebarBottom(fileURLToPath(new URL('../../..', import.meta.url)), output, false); }, { timeout: 180000 });
after(() => rmSync(output, { recursive: true, force: true }));
for (const { width, height, sample } of sidebarBottomScenes) {
  test(`sidebar bottom ${width}x${height}/${sample} moves down again and keeps window chrome usable`, () => {
    const item = reports.find(row => row.width === width && row.height === height && row.sample === sample);
    assert.deepEqual(item.viewport, [width, height]);
    assert.deepEqual(item.initialStorage, { local: 0, session: 0 });
    assert.equal(item.storageRemoved, true);
    assert.equal(item.overflow, false);

    assert.equal(item.chrome.toggleCount, 1); assert.equal(item.chrome.oldWordmark, false);
    if (sample !== 'collapsed') assert.ok(item.chrome.toggle.right <= item.chrome.title.left);
    if (sample === 'collapsed') {
      assert.equal(item.chrome.title.width, 0);
      assert.equal(item.chrome.sidebarHidden, true); assert.equal(item.chrome.expanded, 'false');
      assert.equal(item.keyboardToggle, true);
      assert.ok(item.chrome.header.left >= item.chrome.toolbar.right);
      assert.ok(item.footer.bottom <= height && item.composer.bottom <= item.footer.top);
      return;
    }
    assert.ok(item.sidebar.width > 0 && item.device.width > 0);

    if (item.inspectorLayout) {

      assert.equal(item.inspectorLayout.oldHeading, false); assert.equal(item.inspectorLayout.searchFirst, true);
      assert.ok(item.inspectorLayout.search.top <= item.inspectorLayout.heading.bottom + 1);
      assert.deepEqual(item.orders, { search: true, refresh: true, detailAndBack: true });
    }
    assert.equal(item.chrome.headerVisibility, 'visible');

    assert.ok(item.bottom.top >= 0 && item.bottom.bottom === height, 'device row remains fully visible and reaches the bottom edge');
    assert.ok(item.menu.top >= 0 && item.menu.bottom < item.trigger.top, 'native click opens the menu upward');
    assert.ok(item.menu.left >= 0 && item.menu.right <= width && item.menu.bottom <= height, 'menu stays in viewport');
  });
}
