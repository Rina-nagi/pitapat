const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const inspectContrast = require('./remaining-dialog-contrast.cjs');
const checkRemainingParents = require('./remaining-parent-checks.cjs');
const { measureOverlay, assertOverlayLayout } = require('./overlay-layout-checks.cjs');
const measureRemainingHeadings = require('./remaining-heading-checks.cjs');
module.exports = async ({ scene, output, label, screenshots, checks }) => {
  fs.mkdirSync(output, { recursive: true });
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { label, base: '4938af959bc03d00f36a11b2cb3b0e53add89122', paths, scenes: [], contrasts: [], console: [] };
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  app.on('window-all-closed', () => {}); await app.whenReady();
  let win;
  try {
    for (const platform of checks === 'parents' ? ['desktop'] : ['desktop', 'mobile']) {
      win = new BrowserWindow({ show: false, width: platform === 'desktop' ? 1200 : 390, height: 1000, useContentSize: true, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
      win.webContents.on('console-message', event => report.console.push({ platform, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => { for (let i = 0; i < 150; i++) { if (await js(condition)) return; await delay(20); } throw Error('Not ready: ' + condition); };
      const mouse = async (x, y) => { for (const type of ['mousePressed', 'mouseReleased']) await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); await delay(50); };
      const click = async selector => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); const p = await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});n.scrollIntoView({block:'nearest'});const r=n.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`); await mouse(p.x, p.y); };
      const key = async (name, code) => { for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code }); await delay(75); };
      const fill = async (selector, value) => { await js(`document.querySelector(${JSON.stringify(selector)}).focus()`); await win.webContents.debugger.sendCommand('Input.insertText', { text: value }); await delay(40); };
      const snapshot = async () => js(`(()=>{const n=document.querySelector('#mou367-probe dialog[open],dialog[aria-labelledby=session-history-title],.modal[role=dialog]'),a=document.activeElement;return{focus:{tag:a.tagName,type:a.type||'',id:a.id,label:a.getAttribute('aria-label')||'',text:a.tagName==='BODY'?'':a.textContent.slice(0,120),class:a.className},focusInside:!!n?.contains(a),title:n?[...n.querySelectorAll('h2')].map(x=>x.textContent):[],headingFont:n?.querySelector('h2')?getComputedStyle(n.querySelector('h2')).font:'',headingExpected:n?parseFloat(getComputedStyle(n).getPropertyValue('--font-section'))*parseFloat(getComputedStyle(document.documentElement).fontSize):0,headingSize:n?.querySelector('h2')?parseFloat(getComputedStyle(n.querySelector('h2')).fontSize):0,text:n?.textContent,buttons:n?[...n.querySelectorAll('button')].map(x=>({text:x.textContent,label:x.getAttribute('aria-label'),disabled:x.disabled})):[],regions:n?[n,...n.querySelectorAll('button,input[type=range]')].map(x=>({tag:x.tagName,label:x.getAttribute('aria-label')||x.textContent.slice(0,30),region:getComputedStyle(x).getPropertyValue('-webkit-app-region')})):[],open:!!n,closed:window.probeState?.closed,returned:document.activeElement===window.probeOpener}})()`);
      await win.loadFile(path.join(scene, platform, 'index.html'));
      win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      const opener = platform === 'desktop' ? '[data-window=sample] .window-select' : '.mobile-window';
      await wait(`!!document.querySelector(${JSON.stringify(opener)})`); await click(opener);
      await wait('typeof window.mountProbe === "function"');
      if (platform === 'mobile') await wait('!!document.querySelector("[aria-label=返回小机列表]")');
      if (platform === 'desktop') { await click('.inspector-toggle'); assert.ok(await js('!!document.querySelector(".inspector-open")'), 'both sidebars open'); }
      const mount = async kind => { await js('window.clearProbe()'); await delay(40); await js(`(()=>{window.probeOpener=document.querySelector(${JSON.stringify(platform === 'desktop' ? opener : '[aria-label="返回小机列表"]')});window.probeOpener.focus();window.mountProbe(${JSON.stringify(kind)},{mobile:${platform === 'mobile'}})})()`); await wait('!!document.querySelector("#mou367-probe dialog[open]")'); await delay(120); await js('Promise.all(document.querySelector("#mou367-probe dialog[open]").getAnimations().map(a => a.finished))'); };
      const capture = async name => {
        await js('document.fonts.ready');
        if (screenshots) {
          await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
          fs.writeFileSync(path.join(output, `${label}-${platform}-${name}.png`), (await win.webContents.capturePage()).toPNG());
        }
      };
      const kinds = checks === 'parents' ? [] : platform === 'desktop' ? ['add-device','key','provider','delete','backend','agent-stop','agent-restart','service','phone-enable','phone-revoke','settings','avatar','telegram','workspace','group'] : ['agent-stop','agent-restart','settings'];
      for (const kind of kinds) {
        await mount(kind); const result = { platform, kind, initial: await snapshot() };
        if (label === 'after') {
          result.layout = await js('(' + measureOverlay.toString() + ')("#mou367-probe dialog[open]")');
          assertOverlayLayout(result.layout, `${platform}/${kind}`);
          if (kind === 'settings') {
            assert.equal(await js('getComputedStyle(document.querySelector(".settings-tab-pages")).overflowY'), 'auto', `${platform}/${kind}: setting page scrolls independently`);
          } else assert.equal(result.layout.body.overflow, 'auto', `${platform}/${kind}: shared body retains scrolling`);
        }
        if (kind === 'avatar') { result.fileDisplay = await js('getComputedStyle(document.querySelector("#mou367-probe input[type=file]")).display'); await js('document.querySelector("#mou367-probe input[type=file]").focus({preventScroll:true})'); result.afterFileFocus = await snapshot(); }
        if (label === 'after') await inspectContrast(js, report, `${platform}/${kind}`);
        await capture(kind); await mouse(1, 1); result.backdrop = await snapshot();
        await key('Escape', 27); result.escape = await snapshot();
        assert.equal(result.escape.open, false, `${platform} ${kind} idle Escape closes`);
        assert.equal(result.escape.returned, true, `${platform} ${kind} returns to opener`);
        await mount(kind);
        if (await js('!!document.querySelector("#mou367-probe .close-button")')) { await click('#mou367-probe .close-button'); result.closeButton = await snapshot(); }
        report.scenes.push(result); console.log(platform, kind, JSON.stringify(result.initial.focus));
      }
      if (platform === 'desktop' && checks === 'all') {
        await mount('key');
        await wait('document.querySelector("#login-answer")?.type === "password"');
        await js('window.showSwapRetry()');
        await wait('document.querySelector("#login-answer option[value=retry]")?.textContent === "再填一次"');
        await js('(()=>{const field=document.querySelector("#login-answer");field.value="retry";field.dispatchEvent(new Event("change",{bubbles:true}));})()');
        await click('#mou367-probe .login-prompt button[type=submit]');
        await wait('document.querySelector("#login-answer")?.type === "password" && typeof window.rejectSwapAnswer === "function"');
        assert.equal(await js('document.querySelector("#login-answer").value'), '', 'a new swap-key prompt starts empty even while the old answer is in flight');
        assert.equal(await js('document.querySelector("#login-answer").disabled'), false, 'the previous prompt does not lock the new field');
        await fill('#login-answer', 'synthetic-key');
        await js('window.rejectSwapAnswer()');
        assert.equal(await js('document.querySelector("#login-answer").value'), 'synthetic-key', 'a late failure from the previous prompt does not alter new input');
        await click('#mou367-probe .login-prompt button[type=submit]');
        await wait('window.probeState.writes.length === 2');
        assert.deepEqual(await js('window.probeState.writes'), [['retry-choice', 'retry'], ['new-key', 'synthetic-key']]);
        for (const kind of ['settings','avatar','telegram','delete']) {
          await mount(kind);
          if (kind === 'settings') { await click('#settings-tab-tools'); await click('#mou367-probe [aria-labelledby=permission-label]'); }
          if (kind === 'avatar') { await js('window.seedAvatar()'); await wait('!!document.querySelector("#mou367-probe .has-image")'); await click('#mou367-probe footer button:last-child'); }
          if (kind === 'telegram') { await fill('#mou367-probe input', 'synthetic-token-not-real'); await click('#mou367-probe button[type=submit]'); }
          if (kind === 'delete') await click('#mou367-probe footer button:last-child');
          await wait('window.probeState.writes.length===1'); await delay(50);
          const result = { platform, kind: kind + '-busy', before: await snapshot() }; await capture(kind + '-busy');
          await key('Escape', 27); result.escape = await snapshot(); assert.equal(result.escape.open, true, kind + ' busy Escape blocked');
          if (await js('!!document.querySelector("#mou367-probe .close-button")')) { await click('#mou367-probe .close-button'); result.closeButton = await snapshot(); assert.equal(result.closeButton.open, true, kind + ' busy close blocked'); }
          await mouse(1, 1); result.backdrop = await snapshot();
          await js('window.rejectProbe()'); await delay(100); result.error = await snapshot(); await capture(kind + '-error'); if (label === 'after') await inspectContrast(js, report, `${platform}/${kind}-error`);
          await key('Escape', 27); result.afterError = await snapshot(); assert.equal(result.afterError.open, false, kind + ' retryable failure releases close'); report.scenes.push(result);
        }
        await js('window.clearProbe()'); await delay(40);
        await click('[aria-label="会话菜单"]'); await click('.menu-anchor .popup button:last-child');
        await wait('document.querySelector(".session-history-list")?.getAttribute("aria-busy")==="false"');
        const result = { platform, kind: 'history', initial: await snapshot() }; await capture('history');
        if (label === 'after') await inspectContrast(js, report, 'desktop/history');
        await mouse(1, 1); result.backdrop = await snapshot();
        if (label === 'after') {
          for (let i = 0; i < 4; i++) { await key('Tab', 9); assert.equal((await snapshot()).focusInside, true, 'history keeps Tab inside'); }
          await key('Escape', 27); result.escape = await snapshot();
          assert.equal(result.escape.open, false, 'history Escape closes');
          assert.equal(result.escape.focus.label, '会话菜单', 'history returns to the persistent menu trigger');
          await click('[aria-label="会话菜单"]'); await click('.menu-anchor .popup button:last-child');
        } else { await key('Escape', 27); result.escape = await snapshot(); }
        await click('[aria-label="关闭会话记录"]'); result.closeButton = await snapshot(); report.scenes.push(result);
      }
      if (platform === 'desktop') {
        await checkRemainingParents({ js, wait, click, key, fill, capture, report });
        await measureRemainingHeadings({ js, wait, report });
      }
      if (platform === 'mobile' && label === 'after') {
        win.setContentSize(390, 844);
        await win.webContents.debugger.sendCommand('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, right: 0, bottom: 34, left: 0 } });
        await mount('settings');
        report.safeArea = await js(`(()=>{const n=document.querySelector('#mou367-probe dialog'),r=n.getBoundingClientRect(),s=getComputedStyle(n);return{top:r.top,bottom:r.bottom,contentBottom:r.bottom-parseFloat(s.paddingBottom),height:r.height,viewport:innerHeight,gap:s.getPropertyValue('--dialog-viewport-gap'),maxHeight:s.maxHeight}})()`);
        await capture('settings-safe-area'); await key('Escape', 27);
      }
      win.destroy(); win = null;
    }
    assert.deepEqual(report.console.filter(item => item.level === 'error'), [], 'real renderer Console has no errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { fs.writeFileSync(path.join(output, `${label}-measured.json`), JSON.stringify(report, null, 2)); if (win) win.destroy(); app.exit(report.error ? 1 : 0); }
};
