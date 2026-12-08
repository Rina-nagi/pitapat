const assert = require('node:assert/strict');

function measureOverlay(selector) {
  const root = document.querySelector(selector);
  if (!root) throw Error('Missing overlay measurement scope: ' + selector);
  const rect = node => node.getBoundingClientRect().toJSON();
  const textBoxes = node => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT), boxes = [];
    let text;
    while (text = walker.nextNode()) {
      if (!text.textContent.trim() || !text.parentElement.checkVisibility()) continue;
      const range = document.createRange(); range.selectNodeContents(text);
      for (const box of range.getClientRects()) if (box.width && box.height) boxes.push(box.toJSON());
    }
    return boxes;
  };
  const seen = node => { const box = node.getBoundingClientRect(); return node.checkVisibility() && box.width > 1 && box.height > 1; };
  const title = [...root.querySelectorAll('h2, h3')].find(seen), close = root.querySelector('.close-button');
  const footer = root.querySelector('.ui-dialog-actions, .profile-dialog-footer, .meeting-editor-actions, .ask-reply-actions, footer');
  const buttons = [...(footer || root).querySelectorAll('button')].map(node => ({ text: node.textContent, box: rect(node), textBoxes: textBoxes(node), disabled: node.disabled }));
  const aux = [...root.querySelectorAll('.ui-dialog-description,[role=alert],.profile-description,.avatar-dialog .ui-status-message,.meeting-editor-description,.ask-reply .muted,.project-dialog small,.project-dialog .muted')].filter(node => node.textContent.trim()).map(node => ({ text: node.textContent, opacity: Number(getComputedStyle(node).opacity), font: parseFloat(getComputedStyle(node).fontSize), expected: parseFloat(getComputedStyle(node).getPropertyValue('--font-aux')) * parseFloat(getComputedStyle(document.documentElement).fontSize) }));
  const body = root.querySelector('.ui-dialog-body');
  return { box: rect(root), title: title && rect(title), close: close && { box: rect(close), disabled: close.disabled, opacity: Number(getComputedStyle(close).opacity) }, buttons, aux,
    body: body && { box: rect(body), clientHeight: body.clientHeight, scrollHeight: body.scrollHeight, overflow: getComputedStyle(body).overflowY }, footer: footer && rect(footer),
    viewport: { width: innerWidth, height: innerHeight }, inspectorOpen: !!document.querySelector('.inspector-open'), sidebar: document.querySelector('.sidebar')?.getBoundingClientRect().width, inspector: document.querySelector('.right-inspector')?.getBoundingClientRect().width };
}

function assertOverlayLayout(measurement, label) {
  const { box, title, close, buttons, aux, viewport } = measurement;
  assert.ok(box.width > 0 && box.height > 0, `${label}: overlay is visible`);
  assert.ok(box.left >= -.5 && box.top >= -.5 && box.right <= viewport.width + .5 && box.bottom <= viewport.height + .5, `${label}: overlay fits viewport`);
  if (title && close) assert.ok(title.right <= close.box.left + .5 || title.bottom <= close.box.top + .5, `${label}: title does not overlap close`);
  for (const button of buttons) for (const text of button.textBoxes) assert.ok(text.left >= button.box.left - .5 && text.right <= button.box.right + .5 && text.top >= button.box.top - .5 && text.bottom <= button.box.bottom + .5, `${label}: button text fits ${button.text}`);
  for (let index = 0; index < buttons.length; index++) for (const other of buttons.slice(index + 1)) {
    const first = buttons[index].box, second = other.box;
    assert.ok(first.right <= second.left + .5 || second.right <= first.left + .5 || first.bottom <= second.top + .5 || second.bottom <= first.top + .5, `${label}: action buttons do not overlap`);
  }
  for (const item of aux) {
    assert.ok(item.font >= item.expected - .01, `${label}: auxiliary font role ${item.font} >= ${item.expected}: ${item.text.slice(0, 24)}`);
    assert.equal(item.opacity, 1, `${label}: auxiliary ink is not faded a second time`);
  }
}

module.exports = { measureOverlay, assertOverlayLayout };
