import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderThemeSamples } from './approval-samples.mjs';
import { approvalScenes } from './approval-sample-data.mjs';

const inside = (inner, outer) => inner.left >= outer.left - .5 && inner.right <= outer.right + .5 && inner.top >= outer.top - .5 && inner.bottom <= outer.bottom + .5;
const overlaps = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > .5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > .5;

test('real desktop and mobile approval scenes retain readable controls and exposed failures', { timeout: 150000 }, async t => {
  const output = mkdtempSync(path.join(tmpdir(), 'approval-layout-'));
  const report = await renderThemeSamples(fileURLToPath(new URL('../../..', import.meta.url)), output, 'after');
  try {
    assert.deepEqual(report.errors, []);
    assert.equal(report.samples.length, approvalScenes.length * 3 - 1);
    for (const [platform, width] of [['desktop', 1440], ['desktop', 1100], ['mobile', 390]]) {
      const samples = report.samples.filter(sample => sample.platform === platform && sample.width === width);
      assert.deepEqual(samples.map(sample => sample.sample), approvalScenes.filter(scene => scene !== 'tool-terminal' || width !== 1440));
    }
    await t.test('all three action labels fit without overlap, including 1100 with both side panels and 390 touch targets', () => {
      for (const sample of report.samples) {
        assert.equal(sample.overflow, false, sample.file);
        if (sample.width === 1100) {
          assert.equal(sample.inspectorOpen, true, sample.file);
        }
        for (const card of sample.cards) {

          if (!card.buttons.length) continue;
          assert.equal(card.buttons.length, 3, sample.file);
          for (const [i, button] of card.buttons.entries()) {
            const message = JSON.stringify({ file: sample.file, button });
            assert.ok(inside(button.textBox, button.box) && inside(button.box, card.box), message);
            assert.equal(button.clipped, false, message);

            if (sample.platform === 'mobile') assert.ok(button.box.width >= 44 && button.box.height >= 44, message);
            for (const other of card.buttons.slice(i + 1)) assert.equal(overlaps(button.box, other.box), false, message);
          }
        }
      }
    });
    await t.test('resolved, error and connecting states remain explicit, including the shared editor messages', () => {
      for (const sample of report.samples) {
        const card = sample.cards[0];
        if (sample.sample === 'tool-resolved') assert.match(card.result, /已允许/);
        if (sample.sample === 'meeting-resolved') assert.match(card.result, /已同意/);
        if (sample.sample === 'tool-error') assert.match(card.error, /回答没有送达/);
        if (sample.sample === 'tool-connecting') { assert.match(card.result, /正在确认连接/); assert.ok(card.buttons.every(button => button.disabled)); }
        if (sample.sample === 'meeting-editor-error') assert.match(sample.dialog.error, /回答没有送达/);
        if (sample.sample === 'meeting-editor-connecting') assert.match(sample.dialog.result, /正在确认连接/);
        if (sample.dialog) assert.ok(inside(sample.dialog.box, { left: 0, top: 0, right: sample.width, bottom: 1000 }), sample.file);
      }
    });
    await t.test('both platforms fold all process tools by default and expose them only when expanded', () => {
      for (const sample of report.samples.filter(sample => sample.process)) {
        const group = sample.process;
        assert.equal(group.summary, sample.sample === 'incomplete' ? '×Bash已中断' : 'Used 2 toolsSome failed', sample.file);
        assert.equal(group.open, sample.sample === 'process-expanded', sample.file);
        assert.deepEqual(group.traces, group.open ? [{ status: 'done', visible: true }, { status: 'error', visible: true }] : [], sample.file);
        assert.equal(group.retryVisible, group.open ? 1 : 0, sample.file);
        if (sample.sample === 'incomplete') assert.deepEqual(group.expandedTraces, [{ status: 'done', visible: true }, { status: 'incomplete', visible: true }], sample.file);
      }
    });
  } finally {
    rmSync(output, { recursive: true, force: true }); rmSync(report.scene, { recursive: true, force: true });
  }
});
