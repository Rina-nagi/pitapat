const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const measureFonts = require('./font-sample-measurement.cjs');
module.exports = async function ({ scene, output, label, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], console: [], storage: [] }, delay = ms => new Promise(r => setTimeout(r, ms));
  app.on('window-all-closed', () => {}); await app.whenReady();
  const partitions = path.join(userData, 'Partitions'); fs.mkdirSync(partitions); let win;
  const fontCases = [...['inspector', 'inspector-detail', 'inspector-empty', 'usage', 'usage-details', 'file', 'browser', 'todo', 'image'].map(kind => ({ platform: 'desktop', kind: 'fonts-' + kind, width: 1100 })), ...['usage', 'usage-details'].map(kind => ({ platform: 'desktop', kind: 'fonts-' + kind, width: 850 })), ...['usage', 'usage-details', 'file', 'todo', 'image', 'members', 'members-empty', 'welcome'].map(kind => ({ platform: 'mobile', kind: 'fonts-' + kind, width: 390 }))];
  const cases = [...[1100, 1440].flatMap(width => ['html', 'task', 'browser', 'focus', 'board-focus'].map(kind => ({ platform: 'desktop', kind, width }))),
    ...(process.env.PANEL_SKIP || '').split(',').includes('orders-pages') ? [] : ['orders-pages', 'orders-detail'].map(kind => ({ platform: 'desktop', kind, width: 1440, height: 900 })), ...['html', 'thought'].map(kind => ({ platform: 'mobile', kind, width: 390 })), ...['mac', 'other'].map(system => ({ platform: 'desktop', kind: 'full-' + system, width: 1100 })), ...fontCases];
  const selectors = ['.side-panel', '.side-panel-tabs', '.side-panel-browser-tab', '.side-panel-file-tab', '.side-panel-task-tab', '.side-panel-html-banner', '.side-panel-html-frame', '.side-panel-content', '.side-panel-file-toolbar', '.background-task-detail', '.background-task-waiting', '.background-task-toggle', '.thought-row', '.thought-row .activity-live-output', '.conversation-header', '.conversation-content', '.background-task-action-heading'];
  const styleCode = `n=>{const s=getComputedStyle(n),r=n.getBoundingClientRect();return{edges:['Top','Right','Bottom','Left'].map(edge=>({width:s['border'+edge+'Width'],color:s['border'+edge+'Color']})),shadow:s.boxShadow,outline:s.outlineStyle,outlineWidth:s.outlineWidth,background:s.backgroundColor,color:s.color,padding:s.padding,marginBottom:s.marginBottom,font:s.fontSize,radius:s.borderRadius,width:r.width,height:r.height,x:r.x,y:r.y,region:s.getPropertyValue('-webkit-app-region'),paddingLeft:s.paddingLeft,visible:!!n.getClientRects().length,focus:n.matches(':focus-visible')};}`;
  try {
    for (const { platform, kind, width, height: tall } of cases) {
      const mobile = platform === 'mobile', height = tall || (mobile ? 844 : 1000), context = `${platform}-${kind}-${width}`;
      const storage = path.join(partitions, 'storage-' + context); fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0);
      report.storage.push({ context, path: storage }); const browserSession = session.fromPartition('persist:' + path.basename(storage)); assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, width, height, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, height);
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => { for (let i = 0; i < 200; i++) { if (await js(condition)) return; await delay(25); } throw Error(context + ' not ready: ' + condition + '\n' + await js('document.body.innerText')); };
      const click = async selector => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(100); };
      const capture = async file => { if (!screenshots) return; await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))'); const image = await win.webContents.capturePage(); assert.ok(image.toBitmap().some((n, i) => i % 4 !== 3 && n < 200), 'nonblank screenshot'); fs.writeFileSync(path.join(output, file), image.toPNG()); };
      const pane = {};
      const fontApp = !mobile && (/^fonts-inspector/.test(kind) || ['fonts-file', 'fonts-browser'].includes(kind));
      await win.loadFile(path.join(scene, platform, (kind.startsWith('fonts-') && !fontApp) || (mobile && kind === 'html') ? 'gallery.html' : 'app.html'), { query: { case: kind, platform } });
      win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      if (kind.startsWith('full-')) {
        const navigatorPlatform = kind === 'full-mac' ? 'MacIntel' : 'Linux x86_64';
        assert.equal(await js(`Object.defineProperty(navigator, 'platform', { value: ${JSON.stringify(navigatorPlatform)} }); navigator.platform`), navigatorPlatform);
      }
      assert.deepEqual(await js('panelInitialStorage'), { local: 0, session: 0 }); await wait('!!document.querySelector("#root>*")');
      if (kind.startsWith('fonts-')) {
        if (fontApp) {
          await click('[data-window=primary] .window-select');
          if (kind.startsWith('fonts-inspector')) await click('.inspector-toggle');
          else {
            await js('window.openFileInSidePanel({deviceId:"local",location:"home",path:"notes.md"})');
            await wait('!!document.querySelector(".file-preview .document-scroll")');
            if (kind === 'fonts-browser') {
              const edge = `(()=>{const file=document.querySelector('.side-panel-file-toolbar'),view=document.querySelector('.browser-content:not([hidden]) .browser-viewport');return{top:file?file.getBoundingClientRect().bottom:view.getBoundingClientRect().top+view.clientTop,width:document.querySelector('.side-panel').getBoundingClientRect().width};})()`;
              pane.file = await js(edge);
              await click('.side-panel-browser-tab'); await wait('!!document.querySelector(".browser-content:not([hidden]) .browser-viewport")');
              pane.browser = await js(edge);
            }
            if (kind === 'fonts-file') await js('document.querySelector(".side-panel-file-toolbar [aria-label=文件说明]").focus()');
          }
        }
        const ready = { 'fonts-inspector': '.order-meta code', 'fonts-inspector-detail': '.order-card-open', 'fonts-inspector-empty': '.right-inspector .board-scroll > .ui-state-empty', 'fonts-usage': '.usage-asof', 'fonts-usage-details': '.usage-call', 'fonts-file': '.file-preview .document-scroll', 'fonts-browser': '.side-panel-browser-tab .side-panel-tab-title', 'fonts-todo': '.todo-panel-trigger', 'fonts-image': '.image-viewer-help', 'fonts-members': '.mobile-member-state', 'fonts-members-empty': '.mobile-crew-members p', 'fonts-welcome': '.mobile-welcome' }[kind];
        await wait(`!!document.querySelector(${JSON.stringify(ready)})`);
        if (kind === 'fonts-inspector-detail') { await click('.order-card-open'); await wait('!!document.querySelector(".order-detail>header h3")'); }
        if (kind === 'fonts-todo') { await click('.todo-panel-trigger'); await wait('!!document.querySelector(".todo-panel-popup")'); }
        await js('document.fonts.ready'); await wait('document.getAnimations().every(a=>a.playState!=="running"||a.effect.getTiming().iterations===Infinity||a.timeline instanceof ScrollTimeline)'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
        const points = { 'fonts-inspector': ['.order-meta code'], 'fonts-inspector-detail': ['.order-detail-meta'], 'fonts-usage': ['.usage-asof'], 'fonts-browser': ['.side-panel-browser-tab .side-panel-tab-title'], 'fonts-file': ['.side-panel-file-toolbar>strong', '.side-panel-file-path', '.ui-tooltip:popover-open'], 'fonts-todo': ['.todo-panel-heading>span'], 'fonts-members': ['.mobile-member-state'] }[kind] || [];
        const fontMeasurements = await js(`(${measureFonts.toString()})(${JSON.stringify(points)})`);
        const file = `${label}-${context}.png`;
        await capture(file); report.samples.push({ context, file, fontMeasurements, pane }); console.log(context);
        win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections(); continue;
      }
      if (kind.startsWith('orders-')) {
                await click('[data-window=primary] .window-select');
        await click('.inspector-toggle');
        const cards = 'document.querySelectorAll(".right-inspector .order-card").length';
        await wait(`${cards} === 50`);
        await js('(()=>{const list=document.querySelector(".right-inspector .board-scroll");list.scrollTo(0,list.scrollHeight)})()');
        await wait(`${cards} >= 100`);
        if (kind === 'orders-detail') {
          await js('document.querySelectorAll(".right-inspector .order-card-open")[59].click()');
          await wait('!!document.querySelector(".order-detail>header h3")');
          await wait('!!document.querySelector(".right-inspector .order-detail section")');
          await js(`(()=>{const hit=[...document.querySelectorAll('.right-inspector button')].find(n=>n.textContent.includes('更早的留言'));if(!hit)throw Error('no older-logs row');hit.click();})()`);
          await wait('document.body.innerText.includes("合成留言第 21 条")');
        } else {
          await js('(()=>{const list=document.querySelector(".right-inspector .board-scroll"),card=document.querySelectorAll(".right-inspector .order-card")[54];list.scrollTop=card.offsetTop-40})()');
        }
        await js('document.fonts.ready'); await wait('document.getAnimations().every(a=>a.playState!=="running"||a.effect.getTiming().iterations===Infinity||a.timeline instanceof ScrollTimeline)');
        await delay(150);
        const file = `${label}-${context}.png`;
        await capture(file);
        report.samples.push({ context, file, cards: await js(cards) });
        console.log(context);
        win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections(); continue;
      }
      const processSummary = '.turn-process-summary:has(.process-current-thought)';
      if (mobile && kind === 'thought') { await click('.mobile-window[data-window=primary]'); await click('.turn-process-summary:has(.process-current-thought)'); await wait('!!document.querySelector(".thought-row")'); }
      if (!mobile) {
        await click('[data-window=primary] .window-select');
        if (kind === 'board-focus') await click('[aria-label=切换到终端]');
        await js('window.openFileInSidePanel({deviceId:"local",location:"home",path:"sample.html"})');
        await wait('!!document.querySelector(".side-panel-html-frame")');
        if (kind === 'html') await click('.turn-process-summary:has(.process-current-thought)');
        if (kind === 'task') {
          await wait('document.querySelector("button.background-task-action-heading")?.checkVisibility()');
          assert.equal(await js('!!document.querySelector("button.background-task-action-heading").closest("details")'), false);
          await click('button.background-task-action-heading'); await wait('!!document.querySelector(".background-task-detail")');
        }
        if (['browser', 'focus', 'board-focus'].includes(kind)) await click('.side-panel-browser-tab');
        if (kind.startsWith('full-')) {
          await js('document.querySelector(".side-panel-titlebar [aria-label=铺满]").click()');
          await wait('!!document.querySelector(".side-panel.is-full")');
        }
        assert.equal(await js('document.querySelector(".inspector-toggle").getAttribute("aria-expanded")'), 'false');
      }
      let iframeText;
      if (kind === 'html' || kind.startsWith('full-')) {
        await wait('!!document.querySelector(".side-panel-html-frame")');
        for (let i = 0; i < 200; i++) {
          const frame = win.webContents.mainFrame.frames.find(frame => frame.url.endsWith('/preview.html'));
          if (frame) iframeText = await frame.executeJavaScript('document.readyState==="complete"?document.body.innerText:null');
          if (iframeText) break;
          await delay(25);
        }
        assert.match(iframeText || '', /合成预览页面/); await delay(100);
      }
      await js('document.fonts.ready'); await wait('document.getAnimations().every(a=>a.playState!=="running"||a.effect.getTiming().iterations===Infinity||a.timeline instanceof ScrollTimeline)');
      const item = { context, file: `${label}-${context}.png`, iframeText, focus: {}, extraFiles: [] };
      Object.assign(item, await js(`(()=>{const style=${styleCode};return{viewport:{width:innerWidth,height:innerHeight},surfaces:Object.fromEntries(${JSON.stringify(selectors)}.map(selector=>{const n=document.querySelector(selector);return[selector,n&&style(n)];}).filter(([,n])=>n)),tabs:[...document.querySelectorAll('.side-panel-tabs>.side-panel-browser-tab,.side-panel-file-tab')].map(n=>{const tab=n.matches('button')?n:n.querySelector('button[role=tab]');return{active:tab.getAttribute('aria-selected')==='true',task:n.classList.contains('side-panel-task-tab'),...style(tab)};}),oldTabs:document.querySelectorAll('.background-task-tabs').length,sandbox:document.querySelector('iframe')?.getAttribute('sandbox'),info:document.querySelector('.side-panel-file-toolbar [aria-label=文件说明]')?.getAttribute('aria-description')??null,text:document.body.innerText};})()`));
      if (kind.startsWith('full-')) item.nativeChrome = await js(`(()=>{
        const style=${styleCode},root=document.querySelector('.desktop'),bar=document.querySelector('.side-panel-titlebar'),inset=parseFloat(getComputedStyle(root).getPropertyValue('--native-controls-inset')),r=bar.getBoundingClientRect();
        return {navigatorPlatform:navigator.platform,macos:root.classList.contains('macos'),inset,bar:style(bar),title:style(bar.querySelector('.side-panel-tabs')),dragHit:document.elementFromPoint(Math.max(1,inset/2),r.y+r.height/2)===bar,controls:[...bar.querySelectorAll('.side-panel-actions button')].map(n=>{const b=n.getBoundingClientRect();return {label:n.getAttribute('aria-label'),hit:document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)?.closest('button')===n,...style(n)};})};
      })()`);
      assert.deepEqual(item.viewport, { width, height }); await capture(item.file);
      if (kind.endsWith('focus')) {
        await click('.background-task-toggle'); await wait('!!document.querySelector(".background-task-list button")');
        const press = keyCode => {
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
          if (keyCode === 'Enter') win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
        };
        const focusTargets = ['.background-task-toggle', ...(kind === 'focus' ? [processSummary] : []), 'button.background-task-action-heading', '.background-task-list button'];
        for (const selector of focusTargets) {
          win.webContents.focus();
          for (let i = 0; i < 140; i++) {
            press('Tab'); await delay(15);
            if (await js(`document.activeElement===document.querySelector(${JSON.stringify(selector)})&&document.activeElement.matches(':focus-visible')`)) break;
          }
          assert.ok(await js(`document.activeElement===document.querySelector(${JSON.stringify(selector)})`), selector + ' reached by real Tab');
          item.focus[selector] = await js(`(${styleCode})(document.activeElement)`);
          const file = `${label}-${context}-${selector === processSummary ? 'summary' : selector === '.background-task-toggle' ? 'toggle' : selector.startsWith('button') ? 'heading' : 'row'}.png`; await capture(file); item.extraFiles.push(file);
          if (selector === processSummary) {
            assert.equal(await js('!!document.querySelector(".thought-row")?.checkVisibility()'), false);
            press('Enter');
            await wait('document.querySelector(".thought-row")?.checkVisibility()');
          }
        }
      }
      item.fontMeasurements = await js(`(${measureFonts.toString()})()`);
      report.samples.push(item); console.log(context); win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(n => n.level === 'error'), [], 'real Console has no errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
