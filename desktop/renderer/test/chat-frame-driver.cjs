const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = async function ({ scene, output, label, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], console: [], storage: [] }, delay = ms => new Promise(r => setTimeout(r, ms));
  app.on('window-all-closed', () => {}); await app.whenReady();
  const partitions = path.join(userData, 'Partitions'); fs.mkdirSync(partitions); let win;
  const cases = [
    ...[1100, 1440].flatMap(width => ['app', 'tools', 'live', 'flow', 'command', 'drop', 'board-menu', 'board-drop', 'orders', 'plan', 'idea', 'members', 'terminal-tabs'].map(kind => ({ platform: 'desktop', kind, width }))),
    ...['tools', 'live', 'flow', 'attachment', 'board-menu'].map(kind => ({ platform: 'mobile', kind, width: 390 })),
  ];
  try {
    for (const { platform, kind, width } of cases) {
      const mobile = platform === 'mobile', height = mobile ? 844 : 1000, context = `${platform}-${kind}-${width}`;
      const storage = path.join(partitions, 'storage-' + context); fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0);
      report.storage.push({ context, path: storage }); const browserSession = session.fromPartition('persist:' + path.basename(storage)); assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, width, height, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, height);
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => { for (let i = 0; i < 180; i++) { if (await js(condition)) return; await delay(25); } throw Error(context + ' not ready: ' + condition + '\n' + await js('document.body.innerText')); };
      const click = async selector => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(60); };
      await win.loadFile(path.join(scene, platform, kind === 'app' ? 'app.html' : 'gallery.html'), { query: { case: kind, platform } });
      let fileChoosers = 0;
      win.webContents.debugger.attach('1.3');
      win.webContents.debugger.on('message', (_event, method) => { if (method === 'Page.fileChooserOpened') fileChoosers++; });
      await win.webContents.debugger.sendCommand('Page.enable');
      await win.webContents.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      assert.deepEqual(await js('chatInitialStorage'), { local: 0, session: 0 }); await wait('!!document.querySelector("#root>*")');
      if (kind === 'app') { await click('[data-window=primary] .window-select'); await wait('!!document.querySelector(".session-actions button")'); }
      if (['tools', 'live'].includes(kind)) {
        await click('.turn-process-summary');
        await wait('document.getAnimations().every(animation => animation.playState !== "running" || animation.effect.getTiming().iterations === Infinity || animation.timeline instanceof ScrollTimeline)');
        await click('.trace-block summary'); await wait('!!document.querySelector(".trace-block[open]")');
      }
      if (kind === 'attachment') { await click('[aria-label="添加图片或文件"]'); assert.equal(fileChoosers, 1, 'attachment opens the intercepted native chooser once'); }
      if (kind === 'plan') { await click('.order-card-open'); await wait('!!document.querySelector(".order-detail-plan")'); }
      if (kind === 'board-menu') {
        await js(`(()=>{const n=document.querySelector('textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(n,'/');n.dispatchEvent(new Event('input',{bubbles:true}));})()`);
        await wait('!!document.querySelector(".command-picker-item")');
      }
      if (['drop', 'board-drop'].includes(kind)) {
        await js(`(()=>{const dt=new DataTransfer();dt.items.add(new File(['synthetic'],'sample.txt',{type:'text/plain'}));document.querySelector('form').dispatchEvent(new DragEvent('dragenter',{bubbles:true,dataTransfer:dt}));})()`);
        await wait('!!document.querySelector(".drop-overlay,.board-drop-overlay")');
      }
      await js('document.fonts.ready');
      await wait('document.getAnimations().every(animation => animation.playState !== "running" || animation.effect.getTiming().iterations === Infinity || animation.timeline instanceof ScrollTimeline)');
      await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      const selectors = ['.turn-process-summary', '.trace-block', '.trace-block summary', '.trace-output', '.trace-output .activity-live-output', '.thought-row .activity-live-output', '.flow-process', '.flow-retry', '.flow-error', '.delivery-notice', '.command-row', '.command-marker', '.command-output', '.command-badge', '.composer', '.drop-overlay', '.board-composer', '.board-drop-overlay', '.board-composer>.command-picker', '.command-picker-tag.local', '.board-welcome', '.board-user', '[aria-label="添加图片或文件"]', '.mobile-input-frame', '.conversation-menu-button', '.inspector-toggle', '.todo-panel-trigger', '.conversation-footer', '.session-actions button', '.board-tabs button[aria-selected=true]', '.order-card', '.order-detail-plan', '.order-detail-plan li', '.order-detail-plan [aria-label]', '.timeline-card', '.board-timeline li', '.timeline-dot', '.terminal-tab:not(:has([aria-selected=true]))', '.terminal-tab:has([aria-selected=true])', '.group-member-model'];
      const item = await js(`(()=>{const style=n=>{const s=getComputedStyle(n),r=n.getBoundingClientRect();return{edges:['Top','Right','Bottom','Left'].map(edge=>({width:s['border'+edge+'Width'],color:s['border'+edge+'Color']})),border:s.borderTopWidth,left:s.borderLeftWidth,shadow:s.boxShadow,background:s.backgroundColor,radius:s.borderRadius,position:s.position,padding:s.padding,margin:s.margin,maxHeight:s.maxHeight,width:r.width,height:r.height,x:r.x,y:r.y,bottom:r.bottom,outline:s.outlineStyle};};return{viewport:{width:innerWidth,height:innerHeight},surfaces:Object.fromEntries(${JSON.stringify(selectors)}.map(selector=>{const n=document.querySelector(selector);return[selector,n&&style(n)];}).filter(([,n])=>n)),text:document.body.innerText};})()`);
      item.context = context; item.file = `${label}-${context}.png`; assert.deepEqual(item.viewport, { width, height });
      if (kind === 'attachment') item.picker = await js(`({ inputs: document.querySelectorAll('.mobile-composer input[type="file"]').length, customMenu: !!document.querySelector('.mobile-attachment-menu') })`);
      item.fileChoosers = fileChoosers;
      if (['tools', 'live'].includes(kind)) {
        assert.match(item.text, /读取完成/);
        const card = item.surfaces['.trace-block'], output = item.surfaces['.trace-output'];
        assert.ok(output.bottom <= card.bottom + 1, 'expanded output must not be clipped by the tool row');
      }
      if (kind === 'board-menu') {
        const picker = item.surfaces['.board-composer>.command-picker'], form = item.surfaces['.board-composer'];
        if (label === 'before' && !mobile) { assert.equal(picker.position, 'static', 'B12 baseline must really be nested'); assert.ok(picker.y > form.y && picker.bottom < form.bottom); }
      }
      if (screenshots) fs.writeFileSync(path.join(output, item.file), (await win.webContents.capturePage()).toPNG());
      const focusSelector = kind === 'tools' ? '.trace-block summary' : kind === 'app' ? '.conversation-menu-button' : kind === 'attachment' ? 'textarea' : null;
      if (focusSelector) {
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        item.focus = await js(`(()=>{const n=document.querySelector(${JSON.stringify(focusSelector)});n.focus();const s=getComputedStyle(n),p=getComputedStyle(n.closest('.mobile-input-frame')||n);return{visible:n.matches(':focus-visible'),shadow:s.boxShadow,outline:s.outlineStyle,border:p.borderColor}})()`);
        if (screenshots) { item.focusFile = `${label}-${context}-focus.png`; fs.writeFileSync(path.join(output, item.focusFile), (await win.webContents.capturePage()).toPNG()); }
      }
      report.samples.push(item); console.log(context);
      win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(n => n.level === 'error'), [], 'real Console has no errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
