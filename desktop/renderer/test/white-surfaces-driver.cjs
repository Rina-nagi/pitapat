const { app, BrowserWindow, nativeImage, session } = require('electron');
const measureNativeFocus = require('./native-input-focus.cjs')(nativeImage);
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = async function ({ scene, output, label, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], console: [], storage: [] }, delay = ms => new Promise(r => setTimeout(r, ms));
  app.on('window-all-closed', () => {}); await app.whenReady();
  const partitions = path.join(userData, 'Partitions'); fs.mkdirSync(partitions); let win;
  try {
    for (const platform of ['desktop', 'mobile']) for (const kind of platform === 'desktop' ? ['conversation', 'files', 'image', 'todo', 'device', 'create', 'home', ...(label === 'after' ? ['meeting'] : [])] : ['conversation', 'terminal', 'window-settings', 'history', 'crew', 'meeting', 'file-preview', 'todo', 'files', 'image', 'device', 'home', 'dashboard', 'logs', 'usage', 'settings', 'work', 'windows', 'groups', 'project', 'welcome']) {
      const mobile = platform === 'mobile', width = mobile ? 390 : 1200, height = mobile ? 844 : 1000, context = `${platform}-${kind}`;
      const storage = path.join(partitions, 'storage-' + context); fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0);
      report.storage.push({ context, path: storage }); const browserSession = session.fromPartition('persist:' + path.basename(storage));
      assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, width, height, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, height);
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => { for (let i = 0; i < 180; i++) { if (await js(condition)) return; await delay(25); } throw Error(context + ' not ready: ' + condition + '\n' + await js('document.body.innerText')); };
      const settled = async () => { await wait('!document.querySelector(".mnav-under")'); await delay(40); };
      const click = async selector => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(30); await settled(); };
      const textClick = async (selector, text) => { await wait(`!![...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent===${JSON.stringify(text)})`); await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent===${JSON.stringify(text)}).click()`); await delay(30); await settled(); };
      await win.loadFile(path.join(scene, platform, 'index.html'), { query: { case: kind } });
      win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      if (mobile) await win.webContents.debugger.sendCommand('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, right: 0, bottom: 34, left: 0 } });
      assert.equal(await js('whiteSurfacesFixture.initialStorage'), 0);
      const root = mobile ? '.mnav-current ' : '.desktop:not([hidden]) ';
      if (!mobile) {
        await click('[data-window=primary] .window-select');
        if (await js('document.querySelector(".desktop:not([hidden]) .inspector-toggle").getAttribute("aria-expanded")==="false"')) await click(root + '.inspector-toggle');
        if (['files', 'image'].includes(kind)) { await click(root + '.sidebar-home'); await textClick(root + '.dashboard-card h2', '文件'); }
        if (kind === 'device') { await click(root + '[aria-label="连接菜单"]'); await click('[data-connection-device=local] .connection-device-name'); await js('document.querySelector(".desktop:not([hidden]) .device-page").scrollTop=0'); await textClick(root + '.right-inspector [role=tab]', 'Console'); }
        if (['home', 'create', 'meeting'].includes(kind)) await textClick(root + '.tabs button', 'group');
        if (kind === 'meeting') await textClick('.meeting-list-row strong', '白底合成会议');
        if (kind === 'home') await click(root + '.home-sidebar-name');
        if (kind === 'create') await click(root + '[aria-label="新建群聊"]');
      } else {
        if (['conversation', 'terminal', 'window-settings', 'file-preview', 'todo'].includes(kind)) await click('[aria-label="frontend"]');
        if (kind === 'file-preview') await textClick('.message-path-link', '查看合成文件');
        if (kind === 'terminal') { await click('[aria-label="窗口菜单"]'); await textClick('[role="menuitem"]', '终端看板'); }
        if (kind === 'window-settings') { await click('[aria-label="窗口菜单"]'); await textClick('[role="menuitem"]', '窗口设置'); }
        if (['files', 'image', 'device', 'history', 'logs', 'usage', 'settings', 'work', 'dashboard'].includes(kind)) {
          await click('[aria-label="Dashboard"]');
          if (kind !== 'dashboard') await js(`document.querySelectorAll('.mobile-dashboard-links button')[${{ files: 0, image: 0, device: 1, history: 1, logs: 2, usage: 3, work: 4, settings: 5 }[kind]}].click()`);
          await delay(30); await settled();
        }
        if (kind === 'history') await click('.mobile-agent-card[data-agent=primary] [aria-label="会话记录"]');
        if (['home', 'crew', 'meeting', 'groups'].includes(kind)) await textClick('.mobile-nav button', 'group');
        if (kind === 'home') await textClick('.mobile-group-row strong', '样张家群');
        if (kind === 'crew') await textClick('.mobile-group-row strong', '工单群');
        if (kind === 'meeting') await textClick('.meeting-list-row strong', '白底合成会议');
        if (kind === 'project') {
          await textClick('.mobile-nav button', 'project');
          const project = '.mobile-projects [data-project="shell"]';
          await wait(`!!document.querySelector(${JSON.stringify(project + ' .doing h3')}) && !!document.querySelector(${JSON.stringify(project + ' .ask h3')})`);
          await click(project + ' .project-rest-toggle[aria-expanded="false"]');
          await wait(`!!document.querySelector(${JSON.stringify(project + ' .project-rest-toggle[aria-expanded="true"]')})`);
        }
      }
      if (['files', 'image'].includes(kind)) { await wait('!!document.querySelector(".file-tile")'); await click('.file-tile'); await wait('document.querySelectorAll(".file-tile").length===5'); }
      if (kind === 'image') { await click('.file-tile[aria-label="图片.png"]'); await click('[aria-label="查看图片 图片.png"]'); await wait('document.querySelector(".image-viewer-canvas img")?.complete'); }
      if (kind === 'device') await wait(`!!document.querySelector(${JSON.stringify(mobile ? '.device-agent-status' : '.console-agent')})`);
      if (kind === 'file-preview') { await wait('!!document.querySelector(".mobile-file-page .file-preview .document-scroll")'); await wait('document.querySelector(".mobile-file-page").getBoundingClientRect().x===0'); }
      if (kind === 'meeting') {
        await wait('!!document.querySelector(".meeting-room-heading")');
        if (label === 'after') {
          await wait('!!document.querySelector(".meeting-messages .message-markdown a")');
          assert.equal(await js(`document.querySelector('.meeting-messages .user-message .message-markdown strong')?.textContent`), '提议');
          assert.equal(await js(`document.querySelectorAll('.meeting-messages .message-markdown li').length`), 2);
          assert.equal(await js(`document.querySelector('.meeting-messages pre code')?.textContent.trim()`), '会议室：只显示发言');
          assert.equal(await js(`document.querySelector('.meeting-messages').scrollWidth <= document.querySelector('.meeting-messages').clientWidth`), true);
        }
      }
      if (kind === 'history') await wait('!!document.querySelector(".mobile-history")');
      if (kind === 'terminal') await wait('!!document.querySelector(".terminal-board")');
      if (kind === 'window-settings') await wait('!!document.querySelector(".window-settings")');
      if (kind === 'todo') { await click(root + '.todo-panel-trigger'); await wait('!!document.querySelector(".todo-panel-popup")'); }
      if (kind === 'create') {
        await wait('!!document.querySelector("[aria-label=会议室名称]")');
        await js('document.querySelector("[aria-label=会议室名称]").blur()');
      }
      await js('document.fonts.ready'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      const item = await js(`(()=>{
        const root=${JSON.stringify(root)},kind=${JSON.stringify(kind)};
        const style=n=>{const s=getComputedStyle(n);let p=n,bg;const chain=[];while(p){const c=getComputedStyle(p);chain.push({tag:p.tagName,classes:p.className,background:c.backgroundColor,image:c.backgroundImage});if(!bg&&c.backgroundColor!=='rgba(0, 0, 0, 0)')bg=c.backgroundColor;p=p.parentElement;}return{background:s.backgroundColor,effective:bg,outline:s.outlineStyle,shadow:s.boxShadow,border:s.borderColor,chain};};
        const selectors=['.conversation-pane','.conversation-surface','.conversation-header','.files-page','.device-page','.home-group','.todo-panel-popup','.mobile-shell','.mobile-header','.mobile-conversation','.mobile-page','.mobile-welcome','.mobile-file-page','.meeting-room','.image-viewer-dialog','.image-viewer','.image-viewer-toolbar','.image-viewer-canvas'];
        const surfaces=Object.fromEntries(selectors.map(selector=>{const n=document.querySelector(root+selector)||document.querySelector(selector);return[selector,n&&style(n)];}).filter(([,n])=>n));
        const shell=document.querySelector('.mobile-shell,.mobile-welcome'),sidebar=document.querySelector('.desktop:not([hidden]) .sidebar'),inspector=document.querySelector('.desktop:not([hidden]) .right-inspector');
        const token=(name,prop)=>{const n=document.createElement('i');(shell||document.body).append(n);n.style[prop]='var('+name+')';const v=getComputedStyle(n)[prop];n.remove();return v;};
        const trigger=document.querySelector(root+'.todo-panel-trigger'),field=document.querySelector('[aria-label=会议室名称]');
        return{viewport:{width:innerWidth,height:innerHeight},surfaces,sidebar:sidebar?.getBoundingClientRect().width,inspector:inspector?.getBoundingClientRect().width,inspectorHidden:inspector?.hidden,padding:shell&&{top:getComputedStyle(shell).paddingTop,bottom:getComputedStyle(shell).paddingBottom},todo:trigger&&{expanded:trigger.getAttribute('aria-expanded'),background:getComputedStyle(trigger).backgroundColor,color:getComputedStyle(trigger).color,expectedBackground:token('--surface-selected','backgroundColor'),expectedColor:token('--ink-accent','color')},unfocused:field&&style(field),fileIcons:[...document.querySelectorAll('.file-toolbar svg,.file-grid svg')].map(n=>({width:n.getAttribute('width'),html:n.outerHTML}))};
      })()`);
      if (!mobile && kind === 'conversation') {
        item.segment = await js('(()=>{const n=document.querySelector(".tabs [aria-pressed=true]"),s=getComputedStyle(n),before={border:s.borderColor,background:s.backgroundColor};n.focus();return{before,after:{border:getComputedStyle(n).borderColor,background:getComputedStyle(n).backgroundColor,shadow:getComputedStyle(n).boxShadow,outline:getComputedStyle(n).outlineStyle,visible:n.matches(":focus-visible")}}})()');
      }
      if (kind === 'create') {
        item.closeBefore = await js('(()=>{const n=document.querySelector(".ui-dialog .close-button");n.blur();return{focused:document.activeElement===n,border:getComputedStyle(n,"::before").borderColor}})()');
        await js('document.querySelector(".ui-dialog .close-button").focus()');
        item.close = await js('(()=>{const n=document.querySelector(".ui-dialog .close-button"),s=getComputedStyle(n,"::before");return{visible:n.matches(":focus-visible"),border:s.borderColor,outline:s.outlineStyle,shadow:getComputedStyle(n).boxShadow}})()');
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await js('document.querySelector("[aria-label=会议室名称]").focus()');
        item.focused = await js('(()=>{const n=document.querySelector("[aria-label=会议室名称]"),s=getComputedStyle(n);return{visible:n.matches(":focus-visible"),active:document.activeElement===n,outline:s.outlineStyle,shadow:s.boxShadow,border:s.borderColor}})()');
      }
      item.nativeInputs = [];
      if (!mobile && kind === 'conversation') {
        await click(root + '.identity .editable-avatar');
        await wait('!!document.querySelector(".profile-file-input")');
        const image = fs.readFileSync(path.join(scene, platform, 'assets/dashboard-mascot.png')).toString('base64');
        await js(`(()=>{const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob(${JSON.stringify(image)}),c=>c.charCodeAt(0))],'sample.png',{type:'image/png'}));const n=document.querySelector('.profile-file-input');n.files=data.files;n.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await wait('document.querySelector(".avatar-zoom input")?.disabled===false');
        item.nativeInputs.push(await measureNativeFocus(win, '.avatar-zoom input', output, `${label}-${context}-range`, screenshots));
        await click('[aria-label="关闭头像编辑"]');
      }
      if (kind === 'create') {
        item.nativeInputs.push(await measureNativeFocus(win, '.create-members input[type=checkbox]', output, `${label}-${context}-checkbox`, screenshots));
        await js('document.querySelector("[aria-label=会议室名称]").focus()');
      }
      if (mobile && kind === 'meeting') {
        await textClick('.meeting-room-actions button', '结束');
        await wait('!!document.querySelector("input[type=radio]")');
        item.nativeInputs.push(await measureNativeFocus(win, 'input[type=radio]', output, `${label}-${context}-radio`, screenshots));
        await click('[aria-label="取消结束会议"]');
      }
      if (!mobile && kind === 'home') {
        await click('.home-group-heading .group-interjection-entry');
        await wait('!!document.querySelector(".group-interjection-senders input")');
        item.nativeInputs.push(await measureNativeFocus(win, '.group-interjection-senders input', output, `${label}-${context}-checkbox`, screenshots));
        await click('[aria-label="关闭插话设置"]');
      }
      if (kind === 'logs') {
        await wait('!!document.querySelector(".device-log-filters input[type=checkbox]")');
        item.nativeInputs.push(await measureNativeFocus(win, '.device-log-filters input[type=checkbox]', output, `${label}-${context}-checkbox`, screenshots));
      }
      item.context = context; item.kind = kind; item.platform = platform; item.file = `${label}-${context}.png`;
      assert.deepEqual(item.viewport, { width, height });
      if (!mobile) { assert.ok(item.sidebar > 0); assert.ok(item.inspector > 0); assert.equal(item.inspectorHidden, false); }
      if (screenshots) { await delay(60); fs.writeFileSync(path.join(output, item.file), (await win.webContents.capturePage()).toPNG()); }
      if (kind === 'meeting' && label === 'after') {
        if (mobile) await js('void (window.open = (...args) => { whiteSurfacesFixture.openedLink = args; })');
        await js(`document.querySelector('.meeting-messages .message-markdown a').click()`);
        assert.deepEqual(await js('whiteSurfacesFixture.openedLink'), mobile ? ['https://example.test/meeting', '_blank', 'noopener,noreferrer'] : 'https://example.test/meeting');
      }
      report.samples.push(item); console.log(context);
      win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(n => n.level === 'error'), [], 'real Console has no errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
