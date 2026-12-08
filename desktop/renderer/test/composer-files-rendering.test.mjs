import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { composerFileSamples, composerScenes } from './composer-files-samples.mjs';

test('production chat floats previews just outside the input frame and keeps messages and menus clear; terminal keeps file drop state', { timeout: 360000 }, async () => {
  const output = mkdtempSync(path.join(tmpdir(), 'composer-measurements-'));
  try {
    const reports = await composerFileSamples(fileURLToPath(new URL('../../..', import.meta.url)), output);
    assert.equal(reports.length, composerScenes.length);
    for (const width of [1440, 1280, 1100, 960, 390]) {
      const samples = reports.filter(item => item.width === width && item.height !== 700);
      const empty = samples.find(item => item.sample === 'chat-0');
      assert.equal(empty.attachments, 0);
      for (const count of [1, 2, 10]) {
        const item = samples.find(item => item.sample === `chat-${count}`);
        assert.equal(item.attachments, count);
        assert.equal(item.attached, false, `${width}: previews stay outside the bordered input frame`);
        assert.equal(item.frame.height, empty.frame.height, `${width}: previews do not enlarge the input frame`);
        if (width === 390) {
          assert.ok(item.removeButtons.every(button => button.width >= 44 && button.height >= 44));

        }
      }
      if (width === 390) {
        const many = samples.find(item => item.sample === 'chat-10');
        assert.ok(many.horizontalScroll.height > many.horizontalScroll.clientHeight && many.horizontalScroll.top > 0, 'mobile attachments scroll within the existing height limit');
        continue;
      }
      const many = samples.find(item => item.sample === 'chat-10');
      assert.ok(many.horizontalScroll.width > many.horizontalScroll.client, `${width}: attachment strip scrolls horizontally`);
      if (![1280, 1100].includes(width)) continue;
      for (const name of ['commands', 'mentions']) {
        const item = samples.find(item => item.sample === name);
        assert.ok(item.menu && item.menuOnTop, `${width}: ${name} must remain accessible`);
      }
      assert.ok(samples.find(item => item.sample === 'terminal-drag').drag);
      const terminal = samples.find(item => item.sample === 'terminal-files');
      assert.equal(terminal.attachments, 10);

    }
    for (const item of reports) {
      const label = `${item.width}x${item.height}/${item.sample}`;
      assert.deepEqual(item.viewport, [item.width, item.height]);
      assert.deepEqual(item.initialStorage, { local: 0, session: 0 });
      assert.equal(item.overflow, false, `${label}: viewport overflow`);
      if (item.list) {
        assert.equal(item.attached, false, `${label}: previews stay outside the bordered input frame`);

        assert.ok(item.list.left >= 0 && item.list.right <= item.width, `${label}: preview width fits`);
        assert.ok(item.latest.bottom <= item.list.top, `${label}: latest message is above previews`);
        if (!item.mobile) {
          assert.equal(item.removeButtons.length, item.cards.length, `${label}: every draft retains its removal target`);
          for (const [index, button] of item.removeButtons.entries()) {
            const card = item.cards[index];
            assert.ok(button.left >= card.left && button.right <= card.right && button.top >= card.top && button.bottom <= card.bottom, `${label}: removal stays inside its preview`);
            for (const [otherIndex, otherCard] of item.cards.entries()) {
              if (otherIndex !== index) assert.ok(button.right <= otherCard.left || button.left >= otherCard.right || button.bottom <= otherCard.top || button.top >= otherCard.bottom, `${label}: removal stays clear of sibling previews`);
            }
            assert.ok(button.top >= item.list.top && button.bottom <= item.list.bottom, `${label}: removal is not vertically clipped`);
            assert.ok(button.width <= item.list.width && button.left >= item.list.left && button.right <= item.list.left + item.horizontalScroll.width, `${label}: removal stays within the strip's scrollable reach`);
          }
        }
      } else assert.ok(item.latest.bottom <= item.form.top, `${label}: latest message is above the form`);
      assert.ok(item.scroll.height - item.scroll.top - item.scroll.client < 2, `${label}: still following the bottom`);
      for (const rect of [item.list, item.frame, item.footer].filter(Boolean)) assert.ok(rect.top >= 0 && rect.bottom <= item.height, `${label}: input band stays inside window`);
    }

    const browser = reports.find(item => item.sample === 'browser');
    assert.ok(browser.floating && browser.panel.bottom < browser.list.top, 'floating browser clears draft previews');
    for (const width of [1440, 1100]) {
      const item = reports.find(item => item.width === width && item.sample === 'chat-0');

      assert.ok(item.bottomGaps.frame > 0, 'input frame remains above the window edge');

    }
  } finally { rmSync(output, { recursive: true, force: true }); }
});
