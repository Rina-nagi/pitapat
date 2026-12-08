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
  const cases = [...[1100, 1440].flatMap(width => ['import-file', 'import-conversations', 'import-results', 'import-consent', 'import-compressing', 'collected', 'project-create', 'files', 'document', 'create-group', 'rename'].map(kind => ({ platform: 'desktop', kind, width }))), ...['files', 'document', 'history', 'permission'].map(kind => ({ platform: 'mobile', kind, width: 390 }))];
  const selectors = ['.import-file-box', '.import-file-box button', '.import-conversations', '.import-conversation', '.import-conversation:has(input:checked)', '.import-result', '.import-result.success', '.import-result.error', '.import-compression', '.import-close-confirm', '.composer-stack textarea', '.file-project-create', '.file-project-create input', '.file-project-create button', '.file-toolbar', '.file-toolbar button:not(:disabled)', '.file-tile', '.document-markdown details', '.sidebar-create-dialog input', '.window-row', '.window-row>.editable-avatar img', '.mobile-session-list button', '.mobile-session-list button[aria-current]', '.mobile-session-list button + button', '.mobile-setting-confirm', '.mobile-setting-confirm button', '.mobile-setting-confirm p', '.ui-dialog'];
  try {
    for (const { platform, kind, width } of cases) {
      const mobile = platform === 'mobile', height = mobile ? 844 : 1000, context = `${platform}-${kind}-${width}`;
      const storage = path.join(partitions, 'storage-' + context); fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0);
      report.storage.push({ context, path: storage }); const browserSession = session.fromPartition('persist:' + path.basename(storage)); assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, width, height, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, height);
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const capture = async file => { if (!screenshots) return; for (let i = 0; i < 20; i++) { const image = await win.webContents.capturePage(); if (image.toBitmap().some((n, index) => index % 4 !== 3 && n < 200)) { fs.writeFileSync(path.join(output, file), image.toPNG()); return; } await delay(100); } throw Error(context + ' screenshot stayed blank'); };
      const wait = async condition => { for (let i = 0; i < 200; i++) { if (await js(condition)) return; await delay(25); } throw Error(context + ' not ready: ' + condition + '\n' + await js('document.body.innerText')); };
      const click = async (selector, text) => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); assert.ok(await js(`(()=>{const n=[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>${text ? `n.textContent.includes(${JSON.stringify(text)})` : 'true'});if(!n)return false;n.click();return true})()`)); await delay(70); };
      await win.loadFile(path.join(scene, platform, kind === 'collected' ? 'app.html' : 'gallery.html'), { query: { case: kind, platform } });
      win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      assert.deepEqual(await js('fileInitialStorage'), { local: 0, session: 0 }); await wait('!!document.querySelector("#root>*")');
      if (kind === 'collected') { await click('.collected-side-toggle'); await click('[data-window=sleep] .window-select'); await wait('/这只副窗收了/.test((document.querySelector(".composer-stack textarea")||{}).placeholder||"")'); }
      if (kind === 'project-create' || kind === 'files') { await click('.file-tile', '项目'); await wait('!!document.querySelector(".file-tile.directory")'); if (kind === 'project-create') await click('.file-create-tile'); }
      if (kind === 'permission') { await click('#settings-tab-tools'); await click('[aria-labelledby=permission-label]'); await wait('!!document.querySelector(".mobile-setting-confirm")'); }
      if (kind === 'import-compressing') { await click('[aria-label="关闭导入"]'); await wait('!!document.querySelector(".import-close-confirm")'); }
      await js('document.fonts.ready'); await wait('document.getAnimations().every(a=>a.playState!=="running"||a.effect.getTiming().iterations===Infinity||a.timeline instanceof ScrollTimeline)');
      await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      const item = { context, file: `${label}-${context}.png`, extraFiles: [] };
      const styleCode = `n=>{const s=getComputedStyle(n),r=n.getBoundingClientRect();return{edges:['Top','Right','Bottom','Left'].map(edge=>({width:s['border'+edge+'Width'],color:s['border'+edge+'Color']})),shadow:s.boxShadow,background:s.backgroundColor,color:s.color,radius:s.borderRadius,padding:s.padding,align:s.alignItems,marginTop:s.marginTop,width:r.width,height:r.height,x:r.x,y:r.y,scrollHeight:n.scrollHeight,clientHeight:n.clientHeight};}`;
      if (kind === 'rename') {
        item.rowBefore = await js(`(${styleCode})(document.querySelector('.window-row'))`);
        const file = `${label}-${context}-closed.png`; await capture(file); item.extraFiles.push(file);
        await js(`document.querySelector('.window-row').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:40,clientY:40}))`); await click('[role=menuitem]', '重命名'); await wait('!!document.querySelector(".window-row form")');
      }
      Object.assign(item, await js(`(()=>{const style=${styleCode};return{viewport:{width:innerWidth,height:innerHeight},surfaces:Object.fromEntries(${JSON.stringify(selectors)}.map(selector=>{const n=document.querySelector(selector);return[selector,n&&style(n)];}).filter(([,n])=>n)),details:[...document.querySelectorAll('.document-markdown details')].map(style),rows:[...document.querySelectorAll('.import-conversations>.import-conversation-row')].map(style),labels:[...document.querySelectorAll('.import-conversation')].map(style),sessions:[...document.querySelectorAll('.mobile-session-list button')].map(style),text:document.body.innerText};})()`));
      assert.deepEqual(item.viewport, { width, height });
      if (kind === 'files') {
        item.hover = {};
        for (const selector of ['.file-tile.directory', '.file-refresh']) {
          const point = await js(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
          await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none' }); await delay(80);
          item.hover[selector] = await js(`({style:(${styleCode})(document.querySelector(${JSON.stringify(selector)})),hover:document.querySelector(${JSON.stringify(selector)}).matches(':hover')})`);
          assert.ok(item.hover[selector].hover, selector + ' real hover');
          const file = `${label}-${context}-${selector.slice(1)}.png`; await capture(file); item.extraFiles.push(file);
        }
      }
      if (kind === 'collected') { const n = item.surfaces['.composer-stack textarea']; item.bottomGap = n ? height - n.y - n.height : 0; assert.ok(item.bottomGap >= 0); }
      await capture(item.file);
      if (kind === 'import-conversations') {
        item.scroll = await js(`(()=>{const n=document.querySelector('.import-conversations');n.scrollTop=n.scrollHeight;return{top:n.scrollTop,height:n.scrollHeight,client:n.clientHeight}})()`); assert.ok(item.scroll.top > 0); await delay(70);
        const file = `${label}-${context}-bottom.png`; await capture(file); item.extraFiles.push(file);
      }
      if (kind === 'document') {
        assert.equal(item.details.length, 3);
        await js(`document.querySelectorAll('.document-markdown details:not([open])>summary').forEach(n=>n.click());document.querySelector('.document-markdown details:last-child').scrollIntoView({block:'start'})`); await delay(80);
        const file = `${label}-${context}-expanded.png`; await capture(file); item.extraFiles.push(file);
      }
      const focusSelector = { files: '.file-refresh', history: '.mobile-session-list button', 'create-group': '.sidebar-create-dialog .ui-dialog-actions button', 'import-file': '.import-file-box button' }[kind];
      if (focusSelector) {
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        item.focus = await js(`(()=>{const n=document.querySelector(${JSON.stringify(focusSelector)});n.focus();return{visible:n.matches(':focus-visible'),style:(${styleCode})(n)}})()`);
      }
      report.samples.push(item); console.log(context); win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(n => n.level === 'error'), [], 'real Console has no errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
