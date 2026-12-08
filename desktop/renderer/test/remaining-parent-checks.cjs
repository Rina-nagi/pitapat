const assert = require('node:assert/strict');
const collectRenderedContrast = require('./rendered-contrast.cjs');

module.exports = async function checkRemainingParents({ js, wait, click, key, fill, capture, report }) {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const mount = async kind => { await js('clearProbe()'); await delay(40); await js(`mountParentProbe(${JSON.stringify(kind)})`); await delay(80); };
  report.parents = []; report.retries = [];
  for (const [kind, trigger, parent] of [
    ['service-parent', '.resident-service-actions button:last-child', '.resident-services'],
    ['phone-enable-parent', '.phone-actions button', '.phone-page'],
    ['phone-revoke-parent', '[aria-label="收回示例手机"]', '.phone-page'],
  ]) {
    await mount(kind); const selector = '#mou367-probe ' + trigger;
    await wait(`!!document.querySelector(${JSON.stringify(selector)})`);
    await js(`window.parentOpener=document.querySelector(${JSON.stringify(selector)});parentOpener.focus()`);
    await click(selector); await wait('!!document.querySelector("#mou367-probe dialog[open]")');
    const measured = await js(`(()=>{const n=document.querySelector('#mou367-probe dialog[open]'),h=n.querySelector('h2'),s=getComputedStyle(h),root=parseFloat(getComputedStyle(document.documentElement).fontSize);return{parent:!!n.closest(${JSON.stringify(parent)}),title:h.textContent,font:parseFloat(s.fontSize),expected:parseFloat(s.getPropertyValue('--font-section'))*root,buttons:[...n.querySelectorAll('button')].map(b=>({text:b.textContent,marker:b.dataset.uiControl,font:parseFloat(getComputedStyle(b).fontSize),expected:parseFloat(getComputedStyle(b).getPropertyValue('--font-control'))*root}))}})()`);
    if (report.label === 'after') measured.contrasts = await js('(' + collectRenderedContrast.toString() + ')(' + JSON.stringify([['title', '#mou367-probe dialog h2'], ['action', '#mou367-probe dialog button'], ['body', '#mou367-probe dialog p']]) + ')');
    await capture(kind);
    await key('Escape', 27);
    measured.closed = await js('!document.querySelector("#mou367-probe dialog[open]")');
    measured.returned = await js('document.activeElement===parentOpener');
    report.parents.push({ kind, ...measured });
    assert.equal(measured.parent, true, `${kind}: actual component parent`);
    assert.equal(measured.closed, true); assert.equal(measured.returned, true);
  }
  for (const kind of ['retry-sidebar', 'retry-menu', 'retry-device', 'retry-add']) {
    await mount(kind);
    if (kind === 'retry-menu') await click('#mou367-probe .connection-trigger');
    if (kind === 'retry-add') { await wait('!!document.querySelector("#mou367-probe input[aria-label=设备地址]")'); await fill('#mou367-probe input[aria-label=设备地址]', 'fixture-ssh'); await click('#mou367-probe button[type=submit]'); }
    const selector = '#mou367-probe .device-retry button';
    await wait(`!!document.querySelector(${JSON.stringify(selector)})`);
    const measure = () => js(`(()=>{const b=document.querySelector(${JSON.stringify(selector)}),s=getComputedStyle(b),r=b.getBoundingClientRect();return{text:b.textContent,disabled:b.disabled,marker:b.dataset.uiControl,font:parseFloat(s.fontSize),expected:parseFloat(s.getPropertyValue('--font-control'))*parseFloat(getComputedStyle(document.documentElement).fontSize),height:r.height,copyMarker:document.querySelector('#mou367-probe .device-copy-command')?.dataset.uiControl}})()`);
    const scene = { kind, initial: await measure() }; await capture(kind);
    if (kind === 'retry-device') {
      report.deviceHeadings = await js(`[...document.querySelectorAll('#mou367-probe .device-section h2')].map(n=>({text:n.textContent,font:getComputedStyle(n).fontSize,color:getComputedStyle(n).color}))`);
      report.deviceHeadingColor = await js(`(()=>{const probe=document.createElement('span');probe.style.color='var(--ink)';document.body.append(probe);const color=getComputedStyle(probe).color;probe.remove();return color})()`);
    }
    await click(selector); scene.busy = await measure(); await capture(kind + '-busy');
    assert.equal(scene.busy.text, '正在重连…'); assert.equal(scene.busy.disabled, true);
    await click(selector);
    scene.calls = await js('parentProbe.calls.filter(call=>call.action==="retry")');
    assert.deepEqual(scene.calls, [{ action: 'retry', id: 'parent-remote' }], `${kind}: its actual callback runs once`);
    await js('parentProbe.reject()');
    await wait('!!document.querySelector("#mou367-probe .device-connection-status [role=alert]")');
    scene.error = await js('document.querySelector("#mou367-probe .device-connection-status [role=alert]").textContent');
    scene.afterError = await measure(); await capture(kind + '-error');
    assert.equal(scene.afterError.disabled, false);
    assert.equal(scene.afterError.text, kind === 'retry-add' ? '再试一次' : '现在重连');
    assert.match(scene.error, /合成的重连失败/);
    if (report.label === 'after') {
      scene.contrasts = await js('(' + collectRenderedContrast.toString() + ')(' + JSON.stringify([['retry', selector]]) + ')');
      scene.connectionContrasts = await js('(' + collectRenderedContrast.toString() + ')(' + JSON.stringify([['connection-status', '#mou367-probe .device-connection-status>span:first-child'], ['connection-copy', '#mou367-probe .device-copy-command code'], ['connection-copy-label', '#mou367-probe .device-copy-command span']]) + ')');
      assert.ok(scene.connectionContrasts.length > 0, `${kind}: real connection text sampled`);
      for (const item of scene.connectionContrasts) assert.ok(item.ratio >= 4.5, `${kind}: ${item.role} rendered contrast ${item.ratio}`);
    }
    report.retries.push(scene);
  }
  await js('clearProbe()'); await delay(40);
};
