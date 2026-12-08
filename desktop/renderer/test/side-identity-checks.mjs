import assert from 'node:assert/strict';
import { identityNames } from './side-identity-sample-data.mjs';
import { avatarInitial } from './avatar-initial.mjs';

const firstChar = name => Array.from(name)[0];

const desktop = '.desktop:not([hidden]) ';
const sidebar = '[data-sidebar-device=local] ';
const one = (sample, selector, id) => {
  const node = sample.nodes[selector]?.find(item => !id || item.windowId === id || item.messageId === id);
  assert.ok(node, `${sample.context}: missing ${selector} ${id || ''}`);
  return node;
};
const insideX = (node, parent, label) => {
  assert.ok(node.rect.width > 0 && node.rect.left >= parent.left - 0.75 && node.rect.right <= parent.right + 0.75, `${label}: element escapes its column`);
  const clipped = node.overflow === 'hidden' && node.textOverflow === 'ellipsis' && node.whiteSpace === 'nowrap';
  if (!clipped) assert.ok(node.textRect.left >= parent.left - 0.75 && node.textRect.right <= parent.right + 0.75, `${label}: visible text escapes its column`);
};
const below = (upper, lower, label) => assert.ok(upper.rect.bottom <= lower.rect.top + 0.75, `${label}: lines overlap`);
const identityFont = node => {

  assert.ok(node.fontFamily.includes('Cormorant'), 'identity keeps its name font');
};
const accessible = (sample, role, name) => assert.ok(sample.ax.some(node => node.role === role && node.name === name), `${sample.context}: AX ${role} has complete name ${name}`);
const address = (node, name, label) => {
  assert.equal(node.ariaLabel, name, `${label}: accessible name keeps full address`);
  assert.equal(node.hover, name, `${label}: hover keeps full address`);
};

export function checkSideIdentitySamples(report) {
  assert.equal(report.samples.length, 14, 'all desktop and phone scenes exist');
  assert.equal(report.errors.length, 0, 'real console has no errors');
  assert.equal(report.behaviors.length, 1, 'real sidebar and inline rename checks ran');
  const evidence = [];
  for (const sample of report.samples) {
    const { context } = sample;
    const mouse = context.includes('-long-') ? identityNames.longMouse : identityNames.mouse;
    const isHome = context.endsWith('home-group');
    for (const selector of ['.conversation-thread', '.approval-window-thread', '.mobile-window-thread', '.mobile-conversation-thread', '.home-speaker-thread']) {
      for (const node of sample.nodes[selector]) {
        assert.ok(parseFloat(node.fontSize) >= sample.aux, `${context} ${selector}: thread font below auxiliary role (${node.fontSize} < ${sample.aux}px)`);
        insideX(node, node.parentRect, `${context} ${selector}`);
      }
    }
    if (context.startsWith('desktop') && !isHome) {
      const primary = one(sample, sidebar + '.window-name', 'primary');
      assert.equal(primary.text, identityNames.mouse); identityFont(primary);
      for (const [id, full] of [['sample', identityNames.side], ...context.endsWith('sidebar-side-title') ? [['sleep', identityNames.sleep]] : []]) {
        const name = one(sample, sidebar + '.window-name', id), held = one(sample, sidebar + '.window-side-thread', id);
        assert.equal(name.text, mouse, `${context}: sidebar visible mouse`); identityFont(name);
        assert.equal(sample.nodes[sidebar + '.window-side-thread'].filter(item => item.windowId === id).length, 1, 'side row reuses exactly one held-thread line');
        assert.ok(held.text.startsWith('「') && held.text.endsWith('」'), 'thread remains without held prefix');
        assert.doesNotMatch(held.text, /拿着/);
        address(one(sample, sidebar + '.window-select', id), full, 'sidebar');
        accessible(sample, 'button', full);
        assert.equal(avatarInitial(one(sample, sidebar + '.window-row img', id).src), firstChar(mouse), 'sidebar avatar is the mouse name initial');
        assert.equal(sample.nodes[sidebar + '.window-model'].length, 0, 'sidebar has no model labels');
        const state = one(sample, sidebar + '.window-status', id);
        insideX(name, name.parentRect, 'sidebar name'); insideX(held, held.parentRect, 'held thread');
        assert.ok(name.rect.right <= state.rect.left + 0.75 && held.rect.right <= state.rect.left + 0.75, 'sidebar identity and rightmost status do not overlap');
        below(name, held, 'sidebar name/held');
      }
      const waiter = one(sample, desktop + '.approval-inbox button');
      address(waiter, identityNames.waiting, 'waiting inbox');
      accessible(sample, 'button', identityNames.waiting);
      assert.equal(one(sample, desktop + '.approval-window-label').text, mouse, 'waiting inbox uses shared presentation');
      assert.equal(one(sample, '.approval-window-thread').text, '工具确认整理');
      const main = context.endsWith('primary-title');
      const title = one(sample, desktop + '.private-caption .window-name');
      assert.equal(title.text, main ? identityNames.mouse : mouse, 'desktop title visible identity'); identityFont(title);
      accessible(sample, 'group', main ? identityNames.mouse : identityNames.side);
      assert.equal(one(sample, desktop + '.private-caption .editable-name').ariaLabel, main ? identityNames.mouse : identityNames.side, 'desktop title full accessible identity');
      assert.equal(one(sample, desktop + '.conversation-name').hover, main ? identityNames.mouse : identityNames.side, 'desktop title full hover identity');
      assert.equal(sample.nodes['.conversation-thread'].length, 0, 'desktop title only shows the mouse name');
      const header = one(sample, desktop + '.conversation-header');
      assert.ok(title.rect.top >= header.rect.top && title.rect.bottom <= header.rect.bottom, 'name fits the header');
      if (!main) assert.equal(avatarInitial(one(sample, desktop + '.private-caption img').src), firstChar(mouse), 'header avatar is the mouse name initial');
      insideX(title, title.parentRect, 'desktop title');
      assert.ok(one(sample, desktop + '.private-caption').rect.right <= one(sample, desktop + '.header-actions').rect.left + 0.75, 'desktop title and actions do not overlap');
    }
    if (context.startsWith('mobile') && context.endsWith('window-list')) {
      assert.equal(one(sample, '.mobile-window strong', 'primary').text, identityNames.mouse, 'ordinary phone row stays full');
      assert.equal(sample.nodes['.mobile-window-thread'].filter(node => node.windowId === 'primary').length, 0);
      for (const [id, full] of [['sample', identityNames.side], ['sleep', identityNames.sleep]]) {
        const name = one(sample, '.mobile-window strong', id), thread = one(sample, '.mobile-window-thread', id), state = one(sample, '.mobile-window small:not(.mobile-window-thread)', id);
        assert.equal(name.text, mouse, 'phone list visible mouse'); identityFont(name);
        address(one(sample, '.mobile-window', id), full, 'phone list');
        accessible(sample, 'button', full);
        assert.equal(avatarInitial(one(sample, '.mobile-window img', id).src), firstChar(mouse), 'phone list avatar is the mouse name initial');
        insideX(name, name.parentRect, 'phone row name'); below(name, thread, 'phone name/thread'); below(thread, state, 'phone thread/state');
        if (id === 'sample') {
          assert.equal(thread.text, identityNames.thread);
          const waiting = one(sample, '.mobile-waiting', id);
          assert.equal(waiting.text, '1 个待确认');
          assert.ok(name.rect.right <= waiting.rect.left && thread.rect.right <= waiting.rect.left, 'phone identity and waiting count do not overlap');
        }
      }
    }
    if (context.startsWith('mobile') && context.endsWith('title')) {
      const main = context.endsWith('primary-title'), name = one(sample, '.mobile-heading strong');
      assert.equal(name.text, main ? identityNames.mouse : mouse, 'phone title visible identity'); identityFont(name);
      const status = one(sample, '.mobile-status-link'), header = one(sample, '.mobile-header');
      assert.ok(name.rect.right <= status.rect.left + 0.75 && Math.abs((name.rect.top + name.rect.bottom) / 2 - (status.rect.top + status.rect.bottom) / 2) < 0.75, 'phone name and status share a row without overlap');
      for (const button of sample.nodes['.mobile-header-actions button']) {
        assert.ok(button.rect.width >= 44 && button.rect.height >= 44, 'phone actions keep their touch targets');
        insideX(button, header.rect, 'phone action');
      }
      if (main) assert.equal(sample.nodes['.mobile-conversation-thread'].length, 0, 'ordinary phone title has no new line');
      else {
        address(one(sample, '.mobile-heading [role=group]'), identityNames.side, 'phone title');
        accessible(sample, 'group', identityNames.side);
        const thread = one(sample, '.mobile-conversation-thread');
        assert.equal(thread.text, identityNames.thread); below(name, thread, 'phone title/thread'); below(status, thread, 'phone status/thread');
      }
      insideX(name, one(sample, '.mobile-heading').rect, 'phone title');
      assert.ok(one(sample, '.mobile-heading').rect.right <= one(sample, '.mobile-header-actions').rect.left, 'phone title and actions do not overlap');
    }
    if (isHome) {
      assert.equal(one(sample, '.home-message-meta strong', 'home-primary').text, identityNames.mouse, 'main home speaker unchanged');
      const speaker = one(sample, '.home-speaker', 'home-side'), name = one(sample, '.home-message-meta strong', 'home-side'), thread = one(sample, '.home-speaker-thread', 'home-side');
      address(speaker, identityNames.side, 'home speaker'); assert.equal(speaker.role, 'group');
      accessible(sample, 'group', identityNames.side);
      assert.equal(name.text, identityNames.mouse, 'home speaker matched by complete name'); assert.equal(thread.text, identityNames.thread);
      assert.equal(one(sample, '.home-avatar', 'home-side').text, '旧', 'home avatar still comes from full name');
      below(name, thread, 'home speaker/thread'); insideX(name, speaker.rect, 'home speaker');
      assert.ok(speaker.rect.right <= one(sample, '.home-message-meta time', 'home-side').rect.left, 'home identity and time do not overlap');
    }
    evidence.push(context);
  }
  return evidence;
}
