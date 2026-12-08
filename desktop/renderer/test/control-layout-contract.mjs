import assert from 'node:assert/strict';

const inside = (text, box) => text.left >= box.left - .5 && text.right <= box.right + .5 && text.top >= box.top - .5 && text.bottom <= box.bottom + .5;
const overlaps = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > .5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > .5;

export function checkControlLayout(report) {
  assert.equal(report.error, undefined, report.error);
  assert.equal(report.console.some(entry => entry.platform === 'mobile' && entry.message.includes('Encountered two children with the same key')), false, 'mobile settings siblings must have unique keys');
  assert.deepEqual(report.errors, [], 'sample console errors');
  for (const platform of ['desktop', 'mobile']) {
    for (const name of ['settings', 'history', 'rename', 'avatar', 'create', 'telegram', 'inspector']) {
      const matches = report.closes.filter(entry => entry.platform === platform && entry.name === name);
      assert.equal(matches.length, 1, `missing close sample: ${platform}/${name}`);

    }
  }
  for (const [platform, width] of [['desktop', 1440], ['desktop', 1100], ['mobile', 390]]) {
    const settings = ['settings-model', 'settings-tools', 'settings-window', 'settings-wake'];
    for (const sample of [...settings, 'tool', 'meeting']) {
      const isSettings = settings.includes(sample);
      const frame = report.samples.find(entry => entry.platform === platform && entry.width === width && entry.sample === sample);
      assert.ok(frame, `missing frame ${platform}/${width}/${sample}`);
      assert.ok(frame.box.left >= 0 && frame.box.right <= width, `frame outside viewport ${platform}/${sample}`);
      if (width === 1100) { assert.equal(frame.inspectorOpen, true); assert.ok(frame.sidebar > 0 && frame.inspector > 0, 'both side panes must be open'); }
      assert.ok(frame.buttons.length >= 3, 'empty button scan');
      if (isSettings) assert.equal(frame.buttons.filter(button => button.sharedDialogClose).length, 1, 'exactly one shared settings close button');
      for (const [index, button] of frame.buttons.entries()) {
        const settingsClose = isSettings && button.sharedDialogClose === true && button.text === '关闭窗口设置';
        assert.ok(settingsClose || ['button', 'icon-button', 'switch'].includes(button.marker), `unshared rendered control ${sample}/${button.text}`);
        if (platform === 'mobile') assert.ok(button.box.width >= 44 && button.box.height >= 44, `touch target below 44: ${sample}/${button.text} ${button.box.width}x${button.box.height}`);
        for (const text of button.textBoxes) assert.ok(inside(text, button.box), `button text outside: ${platform}/${width}/${sample}/${button.text}`);
        for (const other of frame.buttons.slice(index + 1)) assert.equal(overlaps(button.visibleBox, other.visibleBox), false, `buttons overlap: ${sample}/${button.text}/${other.text}`);
      }
      assert.ok(frame.aux.length > 0, 'empty auxiliary role scan');
      for (const aux of frame.aux) assert.ok(Number.isFinite(aux.expected) && aux.font >= aux.expected, `auxiliary role shrunk: ${platform}/${sample}/${aux.text} ${aux.font}<${aux.expected}`);
      if (isSettings) for (const row of frame.rows) { assert.equal(overlaps(row.description, row.switch), false, 'switch squeezed by description'); assert.ok(row.switch.width >= (platform === 'mobile' ? 44 : 31), 'switch width shrunk'); }
    }
    assert.ok(report.samples.filter(frame => frame.platform === platform && frame.width === width && settings.includes(frame.sample)).flatMap(frame => frame.rows).length >= 4, 'missing switch rows across settings tabs');
  }
  const device = report.samples.find(entry => entry.platform === 'desktop' && entry.sample === 'add-device');
  assert.ok(device && parseFloat(device.borderRadius) > 0, 'real AddDevice shell CSS must load');
  assert.deepEqual(device.buttons.map(button => [button.text, button.marker]), [['取消', 'button'], ['完成', 'button']], 'both AddDevice actions must be shared');
  const browser = report.samples.find(entry => entry.platform === 'desktop' && entry.sample === 'browser');
  assert.equal(browser?.buttons.length, 2, 'browser address controls must render');
  assert.ok(browser.buttons.every(button => button.marker === 'icon-button'), 'browser address buttons must be shared');
  assert.equal(report.gallery.length, 2, 'missing component gallery');
  for (const gallery of report.gallery) {

    assert.equal(gallery.focusVisible, true, 'keyboard focus must be visible');
    assert.equal(gallery.outline, 'none', 'keyboard focus must not add an outer ring');
    assert.match(gallery.shadow, /inset/, 'keyboard focus keeps an internal marker');
    assert.notEqual(gallery.border, gallery.unfocused, 'keyboard focus changes the existing border');
    assert.equal(gallery.inputs.length, 5, 'all field states must render');
    assert.ok(gallery.inputs.some(input => input.invalid === 'true' && input.description === 'gallery-error-error'), 'field error must be linked');
    if (gallery.platform === 'mobile') assert.ok(gallery.inputs.every(input => input.font >= 16), 'mobile editable font below 16');
  }
  for (const sample of ['MobileApp', 'MobileComposer', 'MobileCrewHeader', 'agent-controls']) {
    const frame = report.samples.find(entry => entry.platform === 'mobile' && entry.sample === sample);
    assert.ok(frame && frame.buttons.length, `missing mobile caller: ${sample}`);
    for (const button of frame.buttons.filter(button => button.marker === 'icon-button')) assert.ok(button.box.width >= 44 && button.box.height >= 44, `mobile icon target below 44: ${sample}/${button.text}`);
    assert.ok(frame.buttons.some(button => button.marker === 'icon-button'), `mobile caller bypasses IconButton: ${sample}`);
  }
}
