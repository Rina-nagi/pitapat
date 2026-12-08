const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = async function ({ scene, output, label, screenshots, only }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], console: [], storage: [] }, delay = ms => new Promise(r => setTimeout(r, ms));
  app.on('window-all-closed', () => {}); await app.whenReady();
  const partitions = path.join(userData, 'Partitions'); fs.mkdirSync(partitions); let win;
  const cases = [
    ...[1100, 1440].flatMap(width => ['conversation', 'dashboard', 'groups'].map(kind => ({ platform: 'desktop', kind, width }))),
    ...['dashboard', 'settings', 'device', 'history', 'conversation', 'groups', 'work', 'welcome', 'files', 'image', 'window-settings', 'terminal', 'crew', 'logs', 'usage'].map(kind => ({ platform: 'mobile', kind, width: 390 })),
    { platform: 'desktop', kind: 'image', width: 1100 },
    ...['desktop', 'mobile'].flatMap(platform => ['approval', 'controls', 'dialog', 'dialog-actions'].map(kind => ({ platform, kind, width: platform === 'desktop' ? 1100 : 390, gallery: true }))),
    ...['history-confirm', 'welcome-pair', 'connection', 'push-off', 'push-on', 'push-error', 'model', 'file-modes', 'file-error', 'file-offline', 'file-read-error', 'home-attachment', 'board-lines'].map(kind => ({ platform: 'mobile', kind, width: 390, gallery: true })),
  ].filter(item => !only || only.split(',').includes(item.kind));
  try {
    for (const { platform, kind, width, gallery } of cases) {
      const mobile = platform === 'mobile', height = mobile ? 844 : 1000, context = `${platform}-${kind}-${width}`;
      const storage = path.join(partitions, 'storage-' + context); fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0);
      report.storage.push({ context, path: storage }); const browserSession = session.fromPartition('persist:' + path.basename(storage)); assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, width, height, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, height);
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => { for (let i = 0; i < 180; i++) { if (await js(condition)) return; await delay(25); } throw Error(context + ' not ready: ' + condition + '\n' + await js('document.body.innerText')); };
      const settled = async () => { await wait('!document.querySelector(".mnav-under")'); await delay(40); };
      const click = async selector => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(30); await settled(); };
      const textClick = async (selector, text) => { await wait(`!![...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent===${JSON.stringify(text)})`); await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent===${JSON.stringify(text)}).click()`); await delay(30); await settled(); };
      await win.loadFile(path.join(scene, platform, gallery ? 'gallery.html' : 'app.html'), { query: { case: kind, platform } });
      win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      assert.deepEqual(await js('frameInitialStorage'), { local: 0, session: 0 });
      await wait('!!document.querySelector("#root>*")');
      const root = mobile ? '.mnav-current ' : '.desktop:not([hidden]) ';
      if (!gallery && !mobile) {
        await click('[data-window=primary] .window-select');
        if (['dashboard', 'image'].includes(kind)) await click(root + '.sidebar-home');
        if (kind === 'image') await textClick(root + '.dashboard-card h2', '文件');
        if (kind === 'groups') { await textClick(root + '.tabs button', 'group'); await click(root + '.session'); await wait('document.getAnimations().every(a=>a.playState!=="running"||a.effect.getTiming().iterations===Infinity||a.timeline instanceof ScrollTimeline)'); }
      } else if (!gallery) {
        if (['conversation', 'window-settings', 'terminal'].includes(kind)) await click('[aria-label="frontend"]');
        if (kind === 'window-settings') { await click('[aria-label="窗口菜单"]'); await textClick('[role="menuitem"]', '窗口设置'); }
        if (kind === 'terminal') { await click('[aria-label="窗口菜单"]'); await textClick('[role="menuitem"]', '终端看板'); }
        if (['files', 'image', 'device', 'history', 'logs', 'usage', 'settings', 'work', 'dashboard'].includes(kind)) {
          await click('[aria-label="Dashboard"]');
          if (kind !== 'dashboard') await js(`document.querySelectorAll('.mobile-dashboard-links button')[${{ files: 0, image: 0, device: 1, history: 1, logs: 2, usage: 3, work: 4, settings: 5 }[kind]}].click()`);
          await delay(30); await settled();
        }
        if (kind === 'history') await click('.mobile-agent-card[data-agent=primary] [aria-label="会话记录"]');
        if (['groups', 'crew'].includes(kind)) await textClick('.mobile-nav button', 'group');
        if (kind === 'crew') await textClick('.mobile-group-row strong', '工单群');
      }
      if (['files', 'image'].includes(kind)) { await wait('!!document.querySelector(".file-tile")'); await click('.file-tile'); await wait('document.querySelectorAll(".file-tile").length===5'); }
      if (kind === 'image') { await click('.file-tile[aria-label="图片.png"]'); await click('[aria-label="查看图片 图片.png"]'); await wait('document.querySelector(".image-viewer-canvas img")?.complete'); }
      if (kind === 'groups') assert.equal(await js('document.body.innerText.includes("群名没读到")'), false, 'group-name fixture must implement the current read boundary');
      if (kind === 'work') await wait('document.querySelector(".mobile-board-state")?.textContent.includes("没有等你拍的事")');
      if (kind === 'device') await wait('!!document.querySelector(".device-agent-status")');
      if (kind === 'history') await wait('!!document.querySelector(".mobile-history")');
      if (kind === 'window-settings') await wait('!!document.querySelector(".window-settings")');
      if (kind === 'approval') await js('document.querySelector(".approval-card details").open=true');
      if (kind === 'board-lines') await wait('!!document.querySelector(".mobile-thread-card")');
      if (kind === 'model') { await click('[data-choice="model"]'); await wait('!!document.querySelector(".model-custom button")'); }
      if (kind === 'file-error') { await click('.file-tile'); await wait('!!document.querySelector(".file-read-feedback [role=alert] + button")'); }
      if (kind === 'file-read-error') await wait('!!document.querySelector(".side-panel-file-state button")');
      await js('document.fonts.ready'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      const item = await js(`(()=>{
        const style=(n,pseudo)=>{const s=getComputedStyle(n,pseudo),r=n.getBoundingClientRect();return{edges:['Top','Right','Bottom','Left'].map(edge=>({width:s['border'+edge+'Width'],color:s['border'+edge+'Color']})),border:s.borderTopWidth,borderBottom:s.borderBottomWidth,borderColor:s.borderTopColor,borderStyle:s.borderTopStyle,shadow:s.boxShadow,background:s.backgroundColor,radius:s.borderRadius,outline:s.outlineStyle,width:r.width,height:r.height,x:r.x,y:r.y,padding:s.padding,visible:n.matches(':focus-visible')};};
        const selectors=['body','.desktop','.sidebar-home','.sidebar-home[aria-current=page]','.session','.session.selected','.ui-segmented>button[aria-pressed=true]','.approval-card:not(.resolved)','.approval-card.resolved','.approval-card pre','.meeting-request-card:not(.resolved)','.meeting-request-card.resolved','.activity-indicator','.image-viewer-controls>button','.jump-latest-button','.mobile-icon-anchor[data-caption] button','.login-expiry-banner','.ui-dialog','.ui-dialog-actions','.ui-field-control','.mobile-pair-form button','.mobile-connection button','.mobile-push button','.mobile-history>button','.mobile-setting-confirm button','.mobile-session-list button','.mobile-settings button[aria-expanded]','.mobile-dashboard-links button','.device-copy-command','.model-custom button','.file-preview-mode','.file-read-feedback button','.side-panel-file-state button','.home-attachment>button'];
        const surfaces=Object.fromEntries(selectors.map(selector=>{const n=document.querySelector(selector);return[selector,n&&style(n)];}).filter(([,n])=>n));
        const buttons=[...document.querySelectorAll('button')].filter(n=>n.getClientRects().length).map(n=>({text:n.textContent.trim(),label:n.getAttribute('aria-label'),classes:n.className,control:n.dataset.uiControl||null,parent:n.parentElement.className,...style(n)}));
        return{viewport:{width:innerWidth,height:innerHeight},surfaces,buttons,closeRing:document.querySelector('.close-button')?style(document.querySelector('.close-button'),'::before'):null,footer:!!document.querySelector('.ui-dialog-actions')};
      })()`);
      item.context = context; item.file = `${label}-${context}.png`; item.gallery = !!gallery;
      if (kind === 'controls') {
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        item.focus = await js(`(()=>{const n=document.querySelector('.ui-segmented>button[aria-pressed=true]');n.focus();const s=getComputedStyle(n);return{visible:n.matches(':focus-visible'),border:s.borderColor,shadow:s.boxShadow,background:s.backgroundColor,outline:s.outlineStyle}})()`);
        if (screenshots) { item.focusFile = `${label}-${context}-focus.png`; fs.writeFileSync(path.join(output, item.focusFile), (await win.webContents.capturePage()).toPNG()); }
        await js('document.activeElement.blur()');
      }
      if (mobile && kind === 'settings' && label === 'before') item.defaultBorderProbe = await js(`(()=>{const rules=[...document.styleSheets].flatMap(s=>[...s.cssRules]);const rule=rules.find(r=>r.selectorText==='button'&&r.style.borderRadius==='22px');const original=rule.style.border;rule.style.removeProperty('border');const n=document.querySelector('.mobile-settings button[aria-expanded]'),s=getComputedStyle(n);const result={width:s.borderTopWidth,style:s.borderTopStyle,color:s.borderTopColor};rule.style.border=original;return result})()`);
      assert.deepEqual(item.viewport, { width, height });
      if (screenshots) { await delay(60); fs.writeFileSync(path.join(output, item.file), (await win.webContents.capturePage()).toPNG()); }
      if (screenshots && mobile && kind === 'approval') {
        await js('document.querySelector(".meeting-request-card.resolved").scrollIntoView({block:"end"})'); await delay(60);
        item.resolvedFile = `${label}-${context}-resolved.png`; fs.writeFileSync(path.join(output, item.resolvedFile), (await win.webContents.capturePage()).toPNG());
      }
      report.samples.push(item); console.log(context);
      win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(n => n.level === 'error'), [], 'real Console has no errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
