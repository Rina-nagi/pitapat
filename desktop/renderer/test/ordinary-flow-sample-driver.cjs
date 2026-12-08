const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ scene, pageRoot, sceneName, output, label, screenshots }) {
  const paths = Object.fromEntries(['home', 'userData', 'sessionData'].map(key => [key, path.join(scene, key)]));
  for (const [key, dir] of Object.entries(paths)) { fs.mkdirSync(dir); app.setPath(key, dir); assert.equal(app.getPath(key), dir); }
  const mobile = sceneName.startsWith('mobile'), after = label === 'flow-after';
  const width = mobile ? 390 : 1100, height = mobile ? 844 : 1120;
  const report = { paths, samples: [], errors: [] };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width, height, webPreferences: { partition: sceneName, sandbox: true, backgroundThrottling: false } });
  win.setContentSize(width, height);
  const js = source => win.webContents.executeJavaScript(source);
  const capture = async name => {
    if (!screenshots) return;
    win.webContents.invalidate(); await wait(100);
    fs.writeFileSync(path.join(output, `${label}-${sceneName}-${name}.png`), (await win.webContents.capturePage()).toPNG());
  };
  try {
    win.webContents.on('console-message', event => { if (event.level === 'error' || event.level === 3) report.errors.push(event.message); });
    if (screenshots) win.webContents.beginFrameSubscription(() => {});
    await win.loadFile(path.join(pageRoot, mobile ? 'mobile' : 'desktop', 'index.html'), { hash: sceneName });
    assert.equal(await js('window.conversationInitialStorage'), 0);
    await js(`document.querySelector(${JSON.stringify(mobile ? '.mobile-window' : '[data-window=sample] .window-select')}).click()`);
    await js('document.fonts.ready');
    if (mobile) {
      await js('Promise.all(document.querySelector(".mnav-current").getAnimations().map(animation=>animation.finished.catch(()=>{})))');
      await wait(35);
      assert.equal(await js('!!document.querySelector(".mnav-under")'), false);
    }
    const mixed = await js(`(()=>{
      const root = document.querySelector(${JSON.stringify(mobile ? '.mobile-messages' : '.conversation-content')});
      const selectors = {process:'.turn-process-summary .trace-title',activity:'section.activity-indicator .activity-label',incoming:'.main-window-message[data-phase=received] .main-window-message-title',reply:'.main-window-message[data-phase=started] .main-window-message-title',compaction:'.compaction-notice span',wash:'.wash-progress span:last-child,.wash-progress',hint:'.wash-hint span:last-child,.wash-hint',flow:'.flow-event.is-standalone .flow-text',body:'.assistant-message .turn-text .message-text'};
      const firstText = node => { const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {acceptNode:n=>n.parentElement.closest('[aria-hidden=true]')||!n.data.trim()?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT}); const text = walker.nextNode(); const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, 1); return range.getBoundingClientRect().left; };
      const positions = Object.fromEntries(Object.entries(selectors).map(([key, selector])=>{const n=root.querySelector(selector);return [key,n?firstText(n):null];}));
      const continuation=root.querySelector('.timeline-continuation'), gapBefore = node=>node.getBoundingClientRect().top-node.previousElementSibling.getBoundingClientRect().bottom;
      const receipt = root.querySelector('.main-window-message[data-phase=started]');
      return { positions, standaloneReply:receipt.parentElement===root && receipt.previousElementSibling?.matches('article.assistant-message'), viewport:[innerWidth,innerHeight], overflow:root.scrollWidth>root.clientWidth, arrow:!!continuation.querySelector(':scope>.message-identity'), innerGap:gapBefore(continuation), outerGap:gapBefore(continuation.nextElementSibling), folded:[...root.querySelectorAll('.turn-timeline .turn-process-items .background-task-action')].every(node=>!node.checkVisibility()), failure:root.querySelector('.turn-process-summary .process-background-outcome')?.textContent, rollup:root.querySelector('.turn-process-summary')?.textContent };
    })()`);
    report.samples.push({ name: sceneName, ...mixed });
    assert.deepEqual(mixed.viewport, [width, height]);
    assert.ok(Object.values(mixed.positions).every(left => Number.isFinite(left) && left >= 0 && left < width), JSON.stringify(mixed));
    const spread = Math.max(...Object.values(mixed.positions)) - Math.min(...Object.values(mixed.positions));
    if (after) {
      assert.equal(mixed.standaloneReply, true, JSON.stringify(mixed));
      assert.equal(mixed.overflow, false);
      assert.equal(mixed.arrow, false);
      assert.equal(mixed.folded, true);
      assert.ok(mixed.innerGap < mixed.outerGap, JSON.stringify(mixed));
      assert.equal(mixed.failure, undefined);
      assert.match(mixed.rollup, /Used 2 tools/);
      assert.doesNotMatch(mixed.rollup, /后台：/);
    } else { assert.ok(spread > 1); assert.equal(mixed.arrow, true); }
    await js('document.querySelector(".compaction-notice").parentElement.scrollTo(0,0)'); await capture('mixed');
    if (after) {
      await inspectIncoming({ win, js, wait, capture, report });
      await inspectReadingRhythm({ js, capture, report });
      await js('document.querySelector(".turn-process-summary").click();');
      await wait(280);
      const expanded = await js(`(()=>{const group=document.querySelector('.turn-process-group'),rows=[...group.querySelectorAll('.background-task-action-heading')];return { original:rows.filter(node=>node.checkVisibility()).map(node=>node.textContent), receipt:document.querySelector('.main-window-message-body').checkVisibility() };})()`);
      assert.equal(expanded.original.length, 2);
      assert.ok(expanded.original[0].endsWith(' launched') && expanded.original[1].endsWith(' 出错了') && expanded.receipt);
      const tools = await js(`([...document.querySelectorAll('.turn-process-group details[open] .trace-block')].map(tool=>({mark:tool.querySelector('.trace-indicator').textContent, duplicate:!!tool.querySelector('.trace-outcome,.trace-chevron')})))`);
      assert.deepEqual(tools, [{ mark: '✓', duplicate: false }, { mark: '×', duplicate: false }]);
      await js('document.querySelector(".turn-process-group details[open] .trace-block summary").click()');
      assert.equal(await js('document.querySelector(".turn-process-group details[open] .trace-block .trace-output").checkVisibility()'), true);
      await js('document.querySelector(".turn-process-group details[open] .trace-block summary").click(); document.querySelector(".turn-process-summary").scrollIntoView({block:"center"})');
      await capture('expanded');
      report.expanded = expanded;
      await inspectMotion({ win, js, wait, capture, report, mobile });
      if (!mobile) {
        win.setContentSize(760, height);
        await wait(100);
        await js('document.querySelector("[data-turn-item=body-between]").scrollIntoView({block:"center"})');
        assert.equal(await js('(()=>{const list=document.querySelector(".conversation-content");return list.scrollWidth>list.clientWidth})()'), false);
        await capture('narrow');
      }
    }
    assert.deepEqual(report.errors, []);
  } catch (error) { report.error = String(error.stack || error); }
  finally {
    if (screenshots) win.webContents.endFrameSubscription();
    win.destroy();
    fs.writeFileSync(path.join(output, `${label}-${sceneName}-computed.json`), JSON.stringify(report, null, 2));
    app.exit(report.error ? 1 : 0);
  }
};

async function inspectIncoming({ win, js, wait, capture, report }) {
  const delivery = await js('[...document.querySelectorAll(".delivery-notice")].map(node => ({ text: node.lastElementChild.textContent, align: getComputedStyle(node).textAlign, mark: !!node.querySelector("[aria-hidden=true]") }))');
  assert.deepEqual(delivery, ['收到一条群消息。', 'lifetick', '盯梢提醒'].map(text => ({ text, align: 'center', mark: false })));
  await js('document.querySelector(".main-window-message[data-phase=received] summary").focus()');
  const focus = await js('document.activeElement.matches(".main-window-message[data-phase=received] summary")');
  assert.equal(focus, true);
  win.webContents.debugger.attach('1.3');
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: '\r' });
  await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
  win.webContents.debugger.detach();
  await wait(70);
  assert.equal(await js('document.querySelector(".main-window-message[data-phase=received]").open'), true);
  await js('document.querySelector(".main-window-message[data-phase=background] summary").click()');
  const receipts = await js(`['received','background'].map(phase=>{
    const box=document.querySelector('.main-window-message[data-phase='+phase+']'),heading=box.querySelector('summary'),body=box.querySelector('.main-window-message-body');
    return {phase,open:box.open,heading:getComputedStyle(heading).justifyContent,body:getComputedStyle(body).textAlign,icon:!!heading.querySelector('.main-window-message-icon'),caret:!!heading.querySelector('.main-window-message-caret'),multiline:body.textContent.includes(String.fromCharCode(10))};
  })`);
  assert.deepEqual(receipts, ['received','background'].map(phase=>({phase,open:true,heading:'center',body:'left',icon:true,caret:false,multiline:true})));
  await js('document.querySelector(".main-window-message[data-phase=received]").scrollIntoView({block:"start"})');
  await capture('incoming-focus');
  await js('document.activeElement.blur()');
  await capture('incoming');
  await js('document.querySelector(".main-window-message[data-phase=background] summary").click()');
  assert.equal(await js('document.querySelector(".main-window-message[data-phase=background]").open'), false);
  report.receipts = receipts;
}

async function inspectReadingRhythm({ js, capture, report }) {
  const rhythm = await js(`(()=>{
    const body=document.querySelector('[data-turn-item=body-between] .message-text'),group=body.closest('.turn-text').previousElementSibling,previous=group.previousElementSibling.querySelector('.message-text');
    const box=node=>node.getBoundingClientRect(),heading=group.querySelector('summary'),mark=heading.querySelector('.process-summary-mark');
    heading.scrollIntoView({block:'center'});
    return {upper:box(heading).top-box(previous).bottom,lower:box(body).top-box(heading).bottom,markWithinRow:box(mark).left>=box(heading).left && box(mark).right<=box(heading).right,failure:document.querySelector('.turn-process-summary .process-rollup-mark ~ .trace-outcome')?.textContent};
  })()`);
  assert.ok(rhythm.upper > rhythm.lower && rhythm.lower >= 0, JSON.stringify(rhythm));
  assert.equal(rhythm.markWithinRow, true);
  assert.equal(rhythm.failure, 'Some failed');
  report.rhythm = rhythm;
  await capture('rhythm');
}

async function inspectMotion({ win, js, wait, capture, report, mobile }) {
  await js('void showLiveFlow()'); await wait(180);
  const selector = '.chat-message:last-of-type .turn-process-summary';
  await js(`document.querySelector('${selector}').click()`); await wait(250);
  const visible = await js(`(()=>{const summary=document.querySelector('${selector}'), expanded=summary.parentElement.querySelector('.trace-spinner'); summary.scrollIntoView({block:'center'}); return expanded.checkVisibility()&&expanded.querySelector('circle')!==null;})()`);
  assert.equal(visible, true);
  const mark = `document.querySelector('${selector} .activity-arc')`;
  const frame = `(()=>{const node=${mark},circle=node.querySelector('circle'), title=node.closest('.turn-process-summary').querySelector('.trace-title'); return { arc:getComputedStyle(circle).strokeDasharray, rotation:getComputedStyle(node).transform, width:node.offsetWidth, height:node.offsetHeight, textLeft:title.getBoundingClientRect().left };})()`;
  const frames = [];
  for (let i = 1; i <= 4; i++) { frames.push(await js(frame)); if (!mobile) await capture(`arc-${i}`); await wait(210); }
  assert.ok(new Set(frames.map(f => f.arc)).size > 1 && new Set(frames.map(f => f.rotation)).size > 1);
  assert.ok(frames.every(f => f.width === frames[0].width && f.height === frames[0].height && f.textLeft === frames[0].textLeft));
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  const running = await js('[...document.querySelectorAll(".activity-arc.is-spinning,.activity-arc.is-spinning circle")].some(node=>node.getAnimations().length)');
  assert.equal(running, false);
  await capture('reduced');
  win.webContents.debugger.detach();
  report.frames = frames;
}
