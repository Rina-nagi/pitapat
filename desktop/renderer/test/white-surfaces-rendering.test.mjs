import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderWhiteSurfaces } from './white-surfaces-samples.mjs';

let report;
before(async () => {
  report = await renderWhiteSurfaces(fileURLToPath(new URL('../../..', import.meta.url)), mkdtempSync(path.join(tmpdir(), 'white-surface-check-')), 'after', false);
}, { timeout: 180000 });
const sample = context => { const result = report.samples.find(item => item.context === context); assert.ok(result, `missing scene ${context}`); return result; };

test('the real desktop conversation scene is present', () => {
  sample('desktop-conversation');
});
test('real file, device and home-group scenes are present', () => {
  sample('desktop-files'); sample('desktop-device'); sample('desktop-home');
  sample('mobile-files'); sample('mobile-device'); sample('mobile-home');
  sample('mobile-file-preview');
});
test('real image-viewer scenes are present on desktop and mobile', () => {
  for (const platform of ['desktop', 'mobile']) sample(`${platform}-image`);
});
test('selected segments and the compact close circle keep visible focus without an extra ring', () => {
  const segment = sample('desktop-conversation').segment, item = sample('desktop-create');
  assert.equal(segment.after.visible, true); assert.equal(segment.after.outline, 'none');
  assert.match(segment.after.shadow, /inset/); assert.notEqual(segment.before.border, segment.after.border);
  assert.equal(segment.before.background, segment.after.background, 'selected result is retained');
  assert.equal(item.close.visible, true); assert.equal(item.close.outline, 'none');
  assert.equal(item.closeBefore.focused, false);
  assert.notEqual(item.closeBefore.border, item.close.border, 'existing close circle border changes');
});
test('new group name has no extra ring and a visibly changed keyboard-focus border', () => {
  const item = sample('desktop-create');
  assert.equal(item.focused.active, true); assert.equal(item.focused.visible, true);
  assert.equal(item.focused.outline, 'none'); assert.equal(item.focused.shadow, 'none');
  assert.notEqual(item.focused.border, item.unfocused.border, 'group name focus must change its existing border');
});
for (const context of ['desktop-conversation', 'desktop-create', 'mobile-meeting', 'mobile-logs', 'desktop-home']) test(`${context} native input focus visibly changes pixels without changing selection or geometry`, () => {
  const input = sample(context).nativeInputs[0];
  assert.ok(input);
  assert.equal(input.states.length, 2);
  const property = input.original.type === 'range' ? 'value' : 'checked';
  assert.notEqual(input.states[0].before[property], input.states[1].before[property], 'keyboard action changes the real selection');
  for (const state of input.states) {
    assert.equal(state.before.active, false); assert.equal(state.before.visible, false);
    assert.equal(state.focused.active, true); assert.equal(state.focused.visible, true);
    assert.equal(state.focused.checked, state.before.checked, 'Tab focus must not toggle selection');
    assert.equal(state.focused.value, state.before.value);
    assert.deepEqual(state.focused.rect, state.before.rect);
    assert.ok((process.platform === 'win32' ? Number.isFinite(state.pixelScale) : Number.isInteger(state.pixelScale)) && state.pixelScale >= 1, 'pixel comparison accounts for the native display scale');
    assert.equal(state.bitmapBytes, state.focusedBytes);
    assert.ok(state.visiblePixels >= Math.ceil(state.controlPixels * .1), `${context} native keyboard focus must visibly change at least 10% of control pixels; visible=${state.visiblePixels}/${state.controlPixels}, checked=${state.before.checked}`);
    assert.equal(state.outsideBytes, 0, 'focus must not add an outside ring');
  }
  if (input.original.type === 'checkbox') assert.equal(input.restored.checked, input.original.checked);
  if (input.original.type === 'range') assert.equal(input.restored.value, input.original.value);
});
test('todo disclosure retains the selected trigger state on both platforms', () => {
  for (const platform of ['desktop', 'mobile']) {
    const context = `${platform}-todo`, item = sample(context);
    sample(context); assert.equal(item.todo.expanded, 'true');
    assert.equal(item.todo.background, item.todo.expectedBackground); assert.equal(item.todo.color, item.todo.expectedColor);

  }
});
test('every mobile page keeps the real safe-area insets', () => {
  for (const kind of ['conversation', 'terminal', 'window-settings', 'history', 'crew', 'meeting', 'file-preview', 'todo', 'files', 'image', 'device', 'home', 'dashboard', 'logs', 'usage', 'settings', 'work', 'windows', 'groups', 'project', 'welcome']) {
    const context = `mobile-${kind}`, item = sample(context);
    sample(context);
    if (kind !== 'welcome') sample(context);
    assert.deepEqual(item.padding, { top: '47px', bottom: '34px' }, context);
  }
  sample('mobile-conversation');
  sample('desktop-meeting');
  assert.equal(report.samples.length, 29); assert.equal(report.storage.length, 29);
  assert.ok(report.storage.every(item => item.removed));
});
