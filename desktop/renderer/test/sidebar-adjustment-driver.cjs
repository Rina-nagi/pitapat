const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ scene, output, label, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], interactions: [], console: [], storage: [] }, delay = ms => new Promise(r => setTimeout(r, ms));
  app.on('window-all-closed', () => {}); await app.whenReady();
  const partitions = path.join(userData, 'Partitions'); fs.mkdirSync(partitions, { recursive: true }); let win;
  try {
    for (const width of [1100, 1440]) for (const kind of ['sidebar', 'dashboard', 'workspace', 'project', 'group', 'click-away', 'keyboard', 'login']) {
      const context = `${width}-${kind}`, storage = path.join(partitions, 'storage-' + context);
      fs.mkdirSync(storage); assert.deepEqual(fs.readdirSync(storage), []);
      const browserSession = session.fromPartition('persist:' + path.basename(storage)); assert.equal(browserSession.getStoragePath(), storage);
      report.storage.push({ context, path: storage });
      win = new BrowserWindow({ show: false, width, height: 1120, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, 1120);
      win.webContents.on('console-message', e => report.console.push({ context, level: e.level, message: e.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => { for (let i = 0; i < 200; i++) { if (await js(condition)) return; await delay(25); } throw Error(context + ' not ready: ' + condition + '\n' + await js('document.body.innerText')); };
      const point = selector => js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});if(!n)throw Error('missing '+${JSON.stringify(selector)});n.scrollIntoView({block:'nearest'});const r=n.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
      const mouse = (type, p) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...p, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
      const move = async p => { await mouse('mouseMoved', p); await delay(170); };
      const away = () => move({ x: width - 12, y: 58 });
      const click = async selector => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); const p = await point(selector); await move(p); await mouse('mousePressed', p); await mouse('mouseReleased', p); await delay(70); };
      const tabTo = async selector => {
        for (let i = 0; i < 100; i++) {
          for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
          await delay(15);
          if (await js(`document.activeElement===document.querySelector(${JSON.stringify(selector)})&&document.activeElement.matches(':focus-visible')`)) { await delay(170); return; }
        }
        throw Error(context + ' Tab did not reach ' + selector);
      };
      const state = (selector, property) => js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)}),a=document.activeElement,heading=n.closest('.window-row,.editable-name,.workspace-heading');return{value:getComputedStyle(n)[${JSON.stringify(property)}],text:n.textContent,active:a.className,focusVisible:a.matches(':focus-visible'),focusWithin:heading.matches(':focus-within'),hover:heading.matches(':hover'),pointer:window.sidebarPointer,animations:n.getAnimations().map(a=>({property:a.transitionProperty,state:a.playState,time:a.currentTime,timing:a.effect?.getTiming()}))}})()`);
      const opacity = async (selector, expected) => { let result = await state(selector, 'opacity'); for (let i = 0; i < 200 && result.value !== expected; i++) { await delay(25); result = await state(selector, 'opacity'); } return result; };
      await win.loadFile(path.join(scene, 'desktop/index.html'));
      win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      await wait('!!window.sidebarInitialStorage&&!!document.querySelector("[data-sidebar-device=local] [data-window=sample] .window-select")');
      const initialStorage = await js('sidebarInitialStorage'); assert.deepEqual(initialStorage, { local: 0, session: 0 });
      const local = '[data-sidebar-device=local]', row = local + ' [data-window=sleep]', root = '.desktop:not([hidden]) ';
      await click(local + ' [data-window=sample] .window-select');
      await click(local + ' .collected-side-toggle'); await wait(`!!document.querySelector('${row} .window-select')`);
      if (kind === 'dashboard') await click(root + '.sidebar-home');
      if (['workspace', 'project', 'group'].includes(kind)) await click(root + `.tabs button:nth-child(${['workspace', 'project', 'group'].indexOf(kind) + 1})`);
      await away();
      if (kind === 'click-away') {
        const item = { width };
        const tipState = () => js(`(()=>{const t=document.querySelector('.ui-tooltip:popover-open'),r=document.querySelector(${JSON.stringify(row)}),a=document.activeElement;return{tip:t?.textContent??null,name:r.querySelector('.window-select').getAttribute('aria-label'),focusVisible:a.matches(':focus-visible'),focusWithin:r.matches(':focus-within')}})()`);
        await click(row + ' .window-select'); await away(); item.rowMouse = await tipState();
        await tabTo(row + ' .window-select'); item.rowKeyboard = await tipState();
        await click(row + ' .window-select'); await away();
        const outside = { x: width - 12, y: 58 }; await mouse('mousePressed', outside); await mouse('mouseReleased', outside);
        await move(await point(row + ' .window-status')); item.rowHover = await tipState();
        await click(root + '.identity-name .name-pencil'); await click(root + '.identity-name .name-cancel'); await away();
        item.nameMouse = await opacity(root + '.identity-name .name-pencil', '0');
        await tabTo(root + '.identity-name .name-pencil'); item.nameKeyboard = await opacity(root + '.identity-name .name-pencil', '1');
        const heading = local + ' .workspace-heading';
        await js(`(()=>{const heading=document.querySelector(${JSON.stringify(heading)});window.sidebarPointer={};document.addEventListener('pointermove',e=>{window.sidebarPointer.move={x:e.clientX,y:e.clientY,target:e.target.className}},true);heading.addEventListener('pointerleave',e=>{window.sidebarPointer.leave={x:e.clientX,y:e.clientY,target:e.relatedTarget?.className??null}})})()`);
        await click(heading + ' .workspace-toggle'); await click(heading + ' .workspace-toggle'); await away();
        item.workspaceMouse = await opacity(heading + ' .workspace-actions', '0');
        await tabTo(heading + ' .workspace-actions button'); item.workspaceKeyboard = await opacity(heading + ' .workspace-actions', '1');
        report.interactions.push(item);
        await click(local + ' .collected-side-toggle');
        await click(row + ' .window-select'); await away();
      }
      if (kind === 'keyboard') { await click(row + ' .window-select'); await away(); await tabTo(row + ' .window-select'); }
      let remoteHover;
      if (kind === 'sidebar') {
        await move(await point('[data-sidebar-device=remote] .sidebar-device-name'));
        remoteHover = await js('getComputedStyle(document.querySelector("[data-sidebar-device=remote] .sidebar-device-name")).backgroundColor');
        await move(await point(local + ' [data-window=expired]'));
      }
      if (kind === 'login') { await js("mountOpening('new-topic')"); await wait('!!document.querySelector(".login-shell .ui-segmented button")'); await away(); }
      await js('document.fonts.ready'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      const item = await js(`(()=>{
        const root='.desktop:not([hidden]) ',box=n=>n.getBoundingClientRect().toJSON();
        const style=n=>{if(!n)return null;const s=getComputedStyle(n),r=box(n);return{rect:r,background:s.backgroundColor,shadow:s.boxShadow,border:s.borderColor,borderWidth:s.borderWidth,font:s.font,color:s.color,radii:['borderTopLeftRadius','borderTopRightRadius','borderBottomRightRadius','borderBottomLeftRadius'].map(key=>{const v=s[key].split(' '),px=(a,size)=>a.endsWith('%')?parseFloat(a)*size/100:parseFloat(a);return{x:px(v[0],r.width),y:px(v[1]||v[0],r.height)}})}};
        const sidebar=document.querySelector(root+'.sidebar'),dashboard=document.querySelector(root+'.sidebar-home'),tabs=document.querySelector(root+'.tabs'),selected=tabs.querySelector('[aria-pressed=true]');
        const row=document.querySelector('[data-sidebar-device=local] [data-window=sleep]'),tip=document.querySelector('.ui-tooltip:popover-open');
        return{viewport:{width:innerWidth,height:innerHeight},sidebar:style(sidebar),dashboard:{...style(dashboard),selected:dashboard.getAttribute('aria-current')==='page'},tabs:{...style(tabs),selected:selected.textContent,button:style(selected)},selectedRow:style(sidebar.querySelector('.window-row.selected')),hoverRow:style(sidebar.querySelector('.window-row:hover')),collected:!!row,collectedToggle:sidebar.querySelector('.collected-side-toggle')?.getAttribute('aria-expanded'),remoteHeading:!!sidebar.querySelector('[data-sidebar-device=remote] .sidebar-device-name'),cards:[...sidebar.querySelectorAll('.workspace .group-card')].map(style),tip:row&&{text:tip?.textContent??null,description:row.querySelector('.window-select').getAttribute('aria-description')},login:[...document.querySelectorAll('.login-shell .ui-segmented')].map(n=>({group:style(n),button:style(n.querySelector('[aria-pressed=true]'))})),alerts:[...sidebar.querySelectorAll('[role=alert]')].filter(n=>n.getClientRects().length).map(n=>n.textContent),overflow:document.documentElement.scrollWidth>innerWidth};
      })()`);
      item.context = context; item.kind = kind; item.width = width; item.initialStorage = initialStorage; item.remoteHover = remoteHover; item.file = `${label}-${context}.png`;
      assert.deepEqual(item.viewport, { width, height: 1120 }); assert.equal(item.overflow, false); assert.deepEqual(item.alerts, [], 'no unexpected sidebar error text');
      if (screenshots) fs.writeFileSync(path.join(output, item.file), (await win.webContents.capturePage()).toPNG());
      report.samples.push(item); console.log(context);
      win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(n => n.level === 'error'), [], 'real Console has no errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
