const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function measurePage(active) {
  const page = document.querySelector(active + ' .global-settings-page');
  const button = page.querySelector('[role=switch]'), track = button.querySelector('.ui-switch-track');
  const style = getComputedStyle(button), box = button.getBoundingClientRect();
  const canvas = document.createElement('canvas'), paint = canvas.getContext('2d', { willReadFrequently: true });
  const color = value => { paint.clearRect(0, 0, 1, 1); paint.fillStyle = value; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data]; };
  const luminance = values => values.slice(0, 3).map(value => { value /= 255; return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4; }).reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
  const thumb = color(getComputedStyle(track, '::after').backgroundColor), fill = color(getComputedStyle(track).backgroundColor);
  const a = luminance(thumb), b = luminance(fill);
  const controls = [...page.querySelectorAll('button,input,select')].filter(node => node.checkVisibility()).map(node => { const r = node.getBoundingClientRect(); return { label: node.getAttribute('aria-label') || node.textContent.trim(), left: r.left, right: r.right }; });
  return { content: [innerWidth, innerHeight], pageOverflow: page.scrollWidth > page.clientWidth, screenOverflow: document.documentElement.scrollWidth > innerWidth, controls, switch: { width: box.width, height: box.height, enabled: button.getAttribute('aria-checked'), disabled: button.disabled, focusVisible: button.matches(':focus-visible'), focused: document.activeElement === button, outline: style.outlineStyle, shadow: style.boxShadow, thumb, fill, contrast: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) }, text: page.innerText };
}

async function press(win, code) {
  const key = code === 'Space' ? ' ' : code, windowsVirtualKeyCode = { Tab: 9, Space: 32, Enter: 13, Escape: 27 }[code];
  for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode,
    ...(code === 'Enter' && type === 'keyDown' ? { text: '\r', unmodifiedText: '\r' } : {}),
  });
  await win.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(resolve))');
}

async function tabTo(context, selector) {
  const { win, js } = context;
  for (let i = 0; i < 160; i++) {
    await press(win, 'Tab');
    if (await js(`document.activeElement===document.querySelector(${JSON.stringify(selector)})`)) return i + 1;
  }
  throw Error('Keyboard did not reach ' + selector);
}

async function inspectStates(context, capture, measure) {
  const { win, js, active, wait } = context, selector = active + ' [role=switch]';
  const debug = win.webContents.debugger;
  debug.attach('1.3');
  await debug.sendCommand('DOM.enable'); await debug.sendCommand('CSS.enable');
  await debug.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const { root } = await debug.sendCommand('DOM.getDocument');
  const { nodeId } = await debug.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector });
  const states = { normal: await measure() }; await capture('normal');
  for (const [name, forcedPseudoClasses] of [['hover', ['hover']], ['pressed', ['hover', 'active']]]) {
    await debug.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses });
    states[name] = await measure(); await capture(name);
  }
  await debug.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
  const tabs = await tabTo(context, selector);
  states.focus = await measure(); states.tabsToSwitch = tabs;
  assert.equal(states.focus.switch.focusVisible, true);
  assert.ok(states.focus.switch.outline !== 'none' || states.focus.switch.shadow !== 'none');
  await capture('focus');
  for (const enabled of ['true', 'false']) {
    await capture('before-space-' + enabled);
    const focused = await js(`document.activeElement===document.querySelector(${JSON.stringify(selector)})`);
    states['focused-before-' + enabled] = focused;
    if (!focused) await tabTo(context, selector);
    await press(win, 'Space');
    await wait(`document.querySelector(${JSON.stringify(selector)}).getAttribute('aria-checked')===${JSON.stringify(enabled)} && !document.querySelector(${JSON.stringify(selector)}).disabled`);
    const result = await measure(); assert.ok(result.switch.contrast >= 3); states['checked-' + enabled] = result;
    await capture('checked-' + enabled);
  }
  await js(`document.querySelector(${JSON.stringify(selector)}).blur()`);
  await js(`(()=>{const button=[...document.querySelectorAll('${active} button')].find(node=>node.textContent.trim()==='关联一台设备');if(!button)throw Error('Missing link action');button.dataset.loginAuditLink='true'})()`);
  await tabTo(context, active + ' [data-login-audit-link]');
  assert.equal(await js(`document.activeElement.matches(':focus-visible')`), true);
  await press(win, 'Enter'); await wait(`!!document.querySelector('dialog[open][aria-labelledby="device-link-code-title"]')`);
  await press(win, 'Escape'); await wait(`!document.querySelector('dialog[open][aria-labelledby="device-link-code-title"]')`);
  states.linkKeyboard = true;
  return states;
}

async function readStates(context, capture, measure) {
  const { service, fakeApp, remount, wait, active, js, win } = context;
  let release;
  service.gate = new Promise(resolve => { release = resolve; });
  try {
    await remount();
    await wait(`document.querySelector('${active} .global-settings-page').innerText.includes('正在读取系统登录项')`);
    const loading = await measure(); assert.equal(loading.switch.disabled, true); await capture('loading');
    release(); service.gate = null;
    await wait(`!document.querySelector('${active} [role=switch]').disabled`);
    fakeApp.readFailure = true; await remount();
    await wait(`document.querySelector('${active} .global-settings-page').innerText.includes('没能读到系统登录项，请重新读取。')`);
    const error = await measure(); assert.equal(error.switch.disabled, true); assert.ok(!error.text.includes('fixture-private-error')); await capture('error');
    const retry = `${active} [aria-labelledby=settings-this-app-title] button:not([role=switch])`;
    await tabTo(context, retry);
    assert.equal(await js(`document.querySelector(${JSON.stringify(retry)}).matches(':focus-visible')`), true);
    fakeApp.readFailure = false; await press(win, 'Enter');
    await wait(`!document.querySelector('${active} [role=switch]').disabled`);
    return { loading, error, recovered: await measure() };
  } finally { release(); service.gate = null; fakeApp.readFailure = false; }
}

module.exports = async function checkAppLoginSample(context) {
  const { win, js, active, output, inspectSystem } = context;
  win.setContentSize(960, 900);
  await context.wait('innerWidth===960'); await js('document.fonts.ready');
  const measure = () => js(`(${measurePage.toString()})(${JSON.stringify(active)})`);
  const capture = async name => {
    fs.writeFileSync(path.join(output, 'quality-' + name + '.json'), JSON.stringify({ page: await measure(), system: inspectSystem() }, null, 2));
    fs.writeFileSync(path.join(output, 'quality-' + name + '.png'), (await win.webContents.capturePage()).toPNG());
  };
  const geometry = await measure();
  await js(`(()=>{const probe=document.createElement('div');probe.id='login-overflow-positive-control';probe.style.cssText='min-width:200vw;width:200vw;height:1px;flex-shrink:0';document.querySelector('${active} .global-settings-page').append(probe)})()`);
  try { assert.equal((await measure()).pageOverflow, true, 'overflow check must catch the known overflowing probe'); }
  finally { await js(`document.querySelector('#login-overflow-positive-control').remove()`); }
  assert.equal(geometry.pageOverflow, false); assert.equal(geometry.screenOverflow, false);
  assert.ok(geometry.text.includes('名字'.repeat(30)), 'real profile name must reach the page');
  assert.equal(await js(`document.body.innerText.includes('LongUnbrokenDeviceName'.repeat(3))`), true);
  assert.ok(geometry.controls.every(row => row.left >= 0 && row.right <= geometry.content[0]));
  assert.ok(geometry.switch.width >= 24 && geometry.switch.height >= 24); assert.ok(geometry.switch.contrast >= 3);
  const states = await inspectStates(context, capture, measure);
  const read = await readStates(context, capture, measure);
  const system = inspectSystem();
  assert.equal(read.recovered.text, geometry.text, 'read error recovery preserves adjacent page text');
  assert.equal(system.saved, false);
  assert.deepEqual(system.calls, [{ openAtLogin: true }, { openAtLogin: false }]);
  return { boundary: 'same product page and IPC; fake system only; trusted CDP keyboard events confined to this webContents; contrast asserted only for enabled paints', geometry, states, read, system };
};
