const { app, BrowserWindow, session } = require('electron');
app.commandLine.appendSwitch('lang', 'zh-CN');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const measure = require('./login-import-measurement.cjs'), contrast = require('./rendered-contrast.cjs');
module.exports = async function({ scene, output, label, screenshots }) {
  const { loginImportScenes } = await import('./login-import-scenes.mjs');
  const home = path.join(scene, 'home'), userData = path.join(scene, 'user-data'); fs.mkdirSync(userData);
  app.setPath('home', home); app.setPath('userData', userData); assert.equal(process.env.HOME, home);
  const report = { paths: { home: app.getPath('home'), userData: app.getPath('userData') }, samples: [], storage: [], console: [], failures: [] };
  assert.equal(report.paths.home, home); assert.equal(report.paths.userData, userData); console.log(JSON.stringify(report.paths));
  app.on('window-all-closed', () => {}); await app.whenReady(); let win;
  const partitions = path.join(userData, 'Partitions'); fs.mkdirSync(partitions);
  try {
    for (const [width, height] of [[1440, 1000], [1100, 1000], [1100, 600]]) for (const kind of loginImportScenes) {
      const context = `${width}-${height}-${kind}`, storage = path.join(partitions, 'storage-' + context); fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0);
      const browserSession = session.fromPartition('persist:' + path.basename(storage)); assert.equal(browserSession.getStoragePath(), storage); report.storage.push({ context, path: storage });
      win = new BrowserWindow({ show: false, webPreferences: { session: browserSession, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, height);
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true), delay = ms => new Promise(r => setTimeout(r, ms));
      const wait = async condition => { for (let i = 0; i < 200; i++) { if (await js(condition)) return; await delay(25); } throw Error('Not ready: ' + condition); };
      try {
        let initialFocus;
        await win.loadFile(path.join(scene, 'index.html'), { query: { mou380Scene: kind, sampleLabel: label } }); await wait('!!window.mountLoginImport && !!document.querySelector(".window-select")');
        if (kind !== 'mobile-setup') { await js('document.querySelector(".window-select").click()'); await wait('!!document.querySelector(".desktop:not([hidden]) .inspector-toggle")'); await js('document.querySelector(".desktop:not([hidden]) .inspector-toggle").click()'); }
        await js('window.loginImportOpener=document.querySelector(".desktop:not([hidden]) .inspector-toggle");loginImportOpener.focus()');
        if (['key', 'provider', 'workspace-error'].includes(kind)) {
          await js(`mountProbe(${JSON.stringify(kind === 'workspace-error' ? 'workspace' : kind)})`);
          if (kind === 'key') await wait('!!document.querySelector("input[type=password]")');
          if (kind === 'provider') await wait('!!document.querySelector(".login-api-settings input")');
          if (kind === 'workspace-error') { await wait('!!document.querySelector("#mou367-probe input")'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))'); initialFocus = await js(`({tag:document.activeElement.tagName,name:document.activeElement.getAttribute('aria-label')||document.activeElement.textContent})`); await js(`(()=>{for(const [selector,value] of [['[aria-label="工作区名字"]','合成工作区'],['[aria-label="默认工作文件夹"]','/sample/work']]){const n=document.querySelector('#mou367-probe '+selector);Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,value);n.dispatchEvent(new Event('input',{bubbles:true}));}})()`); await delay(30); await js(`document.querySelector('#mou367-probe form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`); await wait('!!window.rejectProbe'); await js('rejectProbe()'); await wait('!!document.querySelector("#mou367-probe [role=alert]")'); }
        } else if (kind.startsWith('history')) { await js('document.querySelector("[aria-label=会话菜单]").click()'); await wait('!!document.querySelector(".menu-anchor .popup")'); await js('document.querySelector(".menu-anchor .popup button:last-child").click()'); }
        else if (kind !== 'mobile-setup') await js(`mountLoginImport(${JSON.stringify(kind)})`);
        if (kind !== 'mobile-setup') await wait('!!document.querySelector("dialog[open]")');
        if (kind.startsWith('history')) await wait('document.querySelector(".session-history-list")?.getAttribute("aria-busy")==="false"');
        if (kind === 'history-enabled') await wait('!!document.querySelector(".session-history-actions button:last-child:not(:disabled)")');
        if (kind === 'import-close') { await js(`document.querySelector('[aria-label="关闭导入"]').click()`); await wait('!!document.querySelector(".import-close-confirm")'); }
        await js('document.fonts.ready'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
        win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Accessibility.enable'); const ax = await win.webContents.debugger.sendCommand('Accessibility.getFullAXTree');
        const item = await js(`(${measure.toString()})()`); Object.assign(item, { context, kind, initialFocus, name: ax.nodes.find(n => n.role?.value === 'dialog')?.name?.value, file: `${label}-${context}.png` }); report.samples.push(item);
        const selector = 'dialog[open] :is(.login-prompt label,.login-preview-note,.login-steps li,.login-steps li>span,.login-option:not(:disabled) small,.session-history-meta,.session-history-orders,.ui-field-hint,.ui-field-error,.login-description,.login-notification,.login-auth-box p,.login-auth-box small,.login-auth-status,.login-custom-provider span,.login-connection-card:not(:disabled) span,.login-provider-card:not(:disabled) span,[role=alert],.login-provider-toggle,a,.import-end,.import-dialog .ui-status-message,.import-compression,.import-result small,.import-result p,.import-row-note,.import-skipped,.import-conversation small,.import-file-box small,.import-close-confirm small)';
        await js(`(()=>{for(const n of document.querySelectorAll('dialog[open] input[placeholder]:not(:disabled)')){const p=document.createElement('span'),style=getComputedStyle(n,'::placeholder');p.className='login-import-placeholder-probe';p.textContent=n.placeholder;p.style.cssText='position:absolute;left:0;top:0;';p.style.color=style.color;p.style.opacity=style.opacity;p.style.backgroundColor=getComputedStyle(n).backgroundColor;n.parentElement.appendChild(p);}})()`);
        item.contrast = await js(`(${contrast.toString()})([['text',${JSON.stringify(selector)}],['placeholder','.login-import-placeholder-probe']])`);
        await js(`document.querySelectorAll('.login-import-placeholder-probe').forEach(n=>n.remove())`);
        assert.deepEqual(item.viewport, { width, height }); assert.equal(item.initialStorage, 0);
        if (screenshots) {
          await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))'); fs.writeFileSync(path.join(output, item.file), (await win.webContents.capturePage()).toPNG());
          if (width === 1100 && height === 1000 && ['import-window', 'import-source', 'import-file', 'import-conversations', 'import-pages', 'import-success', 'mobile-setup'].includes(kind)) {
            const selector = kind === 'mobile-setup' ? '.dashboard-cards' : 'dialog[open]';
            const clip = await js(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:Math.floor(r.x),y:Math.floor(r.y),width:Math.ceil(r.right)-Math.floor(r.x),height:Math.ceil(r.bottom)-Math.floor(r.y)}})()`);
            item.contentFile = `${label}-${context}-content.png`; fs.writeFileSync(path.join(output, item.contentFile), (await win.webContents.capturePage(clip)).toPNG());
          }
        }
        if (label === 'after') {
          const check = (ok, why) => { if (!ok) report.failures.push(context + ': ' + why); };
          for (const font of item.fonts) check(font.actual >= font.expected, `aux font ${font.selector}: ${font.actual}<${font.expected}`);
          if (item.heading) check(item.heading.actual === item.heading.expected, 'heading role');
          if (item.code) check(item.code.actual === item.code.expected, 'code page role');
          for (const row of item.contrast) check(row.ratio >= 4.5, `contrast ${row.text.slice(0,60)} = ${row.ratio}`);
          for (const row of item.disabled) check(JSON.stringify(row.actual) === JSON.stringify(row.expected), 'disabled style ' + row.class);
          for (const row of item.layouts) for (let i = 0; i < row.children.length; i++) {
            const a = row.children[i].box; check(a.x >= row.box.x - 1 && a.right <= row.box.right + 1, 'child outside ' + row.selector);
            for (const child of row.children.slice(i + 1)) { const b = child.box; check(Math.min(a.right,b.right)-Math.max(a.x,b.x)<=1 || Math.min(a.bottom,b.bottom)-Math.max(a.y,b.y)<=1, 'children overlap ' + row.selector); }
          }
          for (const row of item.texts) for (const r of row.rects) check(r.x >= row.parent.x - 1 && r.right <= row.parent.right + 1, 'text outside ' + row.text.slice(0,40));
          if (item.footer) check(item.footer.y >= 0 && item.footer.bottom <= height, 'footer visible');
          check(!item.secretVisible, 'secret not in visible text');
          if (kind === 'launch') check(item.directoryLabel === '工作目录', 'directory accessible label');
        }
        if (kind === 'import-conversations') {
          await js(`(()=>{const flow=window.loginImportScene.flow,item=flow.state.items[0];flow.patch({items:Array.from({length:16},(_,i)=>({...item,uuid:'scroll-'+i,sessionId:'scroll-'+i})),total:16,nextCursor:null,selected:[]});})()`);
          await wait('document.querySelectorAll(".import-conversation").length===16'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
          item.overflow = { initial: await js(`(${measure.toString()})().scroll`) };
          await js(`(()=>{const dialog=document.querySelector('dialog[open]'),list=dialog.querySelector('.import-conversations'),body=dialog.querySelector('.ui-dialog-body')||dialog;list.scrollTop=list.scrollHeight;body.scrollTop=body.scrollHeight;})()`);
          await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))'); item.overflow.scrolled = await js(`(${measure.toString()})().scroll`);
          if (screenshots) fs.writeFileSync(path.join(output, `${label}-${context}-overflow.png`), (await win.webContents.capturePage()).toPNG());
          if (label === 'after') {
            const { initial, scrolled } = item.overflow; assert.ok(initial.list.scrollHeight > initial.list.clientHeight, 'long list really overflows'); assert.ok(scrolled.list.scrollTop > 0, 'inner list scrolls');
            if (height === 600) assert.ok(initial.body.scrollHeight <= initial.body.clientHeight, 'long list outer body does not overflow');
            assert.ok(scrolled.footer.y >= 0 && scrolled.footer.bottom <= height, 'long list footer stays visible');
          }
        }
        if (!['key', 'provider', 'workspace-error', 'history', 'history-enabled', 'mobile-setup'].includes(kind)) { await js('clearLoginImport()'); await js('new Promise(r=>requestAnimationFrame(r))'); item.returned = await js('document.activeElement===loginImportOpener'); assert.equal(item.returned, true); }
        console.log(context);
      } catch (error) { report.failures.push(context + ': ' + error.stack); }
      win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(row => row.level === 'error'), [], 'real renderer Console');
    assert.deepEqual(report.failures, [], 'complete render batch');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
