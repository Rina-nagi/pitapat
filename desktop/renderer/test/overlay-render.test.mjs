import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderOverlaySamples } from './overlay-samples.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

test('real overlays retain the complete native behavior matrix and fit desktop/mobile with actual type roles', { timeout: 200000 }, async () => {
  const output = mkdtempSync(path.join(tmpdir(), 'mou360-render-test-'));
  const report = await renderOverlaySamples(repo, output, 'after', false);
  assert.deepEqual(report.errors, []);
  assert.equal(report.samples.length, 24);
  for (const width of [1440, 1200]) for (const sample of ['rename', 'archive', 'project-create', 'project-edit', 'project-archive', 'meeting-edit', 'meeting-reject', 'ask-reply', 'window-menu', 'menu-to-rename', 'group-menu']) {
    const scene = report.samples.find(item => item.platform === 'desktop' && item.width === width && item.sample === sample);
    assert.ok(scene, `desktop ${width} ${sample}`);
    assert.ok(scene.inspectorOpen && scene.sidebar > 0 && scene.inspector > 0);
  }
  for (const [platform, width, sample] of [['desktop', 1200, 'project-create'], ['desktop', 1200, 'ask-reply'], ['mobile', 390, 'meeting-edit'], ['mobile', 390, 'meeting-reject']]) {
    const scene = report.samples.find(item => item.platform === platform && item.width === width && item.sample === sample);
    assert.ok(scene?.aux.length > 0, `${platform} ${width} ${sample} measures real auxiliary text`);
  }
  const cases = new Map(report.behaviors.map(item => [item.id, item]));
  for (const kind of ['rename', 'archive', 'project-create', 'project-edit', 'project-archive', 'meeting-edit', 'meeting-reject', 'ask-reply']) {
    for (const action of ['initial focus', 'idle Escape closes', 'Escape returns focus', 'idle parent removes overlay', 'idle parent returns focus', 'pending Escape stays', 'pending backdrop stays', 'pending parent removes overlay', 'idle resize and scroll stay open', 'pending resize and scroll stay open', 'pending result keeps original callback ownership']) assert.equal(cases.get(`${kind}: ${action}`)?.passed, true, `${kind}: ${action}`);
  }
  for (const kind of ['window-menu', 'group-menu']) for (const action of ['opens via right', 'opens via context-key', 'opens via shift-f10', 'outside pointer closes', 'outside focus closes', 'outside scroll closes', 'bottom-right 8px inset', 'resize reclamps to 8px', 'parent removes open menu', 'action closes menu before modal opens on top', 'removed trigger and repeated close fall back to document']) assert.equal(cases.get(`${kind}: ${action}`)?.passed, true, `${kind}: ${action}`);
  for (const id of ['rename: idle close button closes', 'rename: pending close button is disabled and grey', 'rename: idle backdrop stays', 'ask-reply: idle backdrop closes', 'rename: parent unmount honors explicit returnFocusRef', 'long dialog only scrolls its middle']) assert.equal(cases.get(id)?.passed, true, id);
});
