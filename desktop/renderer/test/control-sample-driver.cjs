const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ scene, output, label, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], closes: [], gallery: [], console: [], errors: [] };
  app.on('window-all-closed', () => {}); await app.whenReady();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let win;
  try {
    for (const platform of ['desktop', 'mobile']) {
      win = new BrowserWindow({ show: false, width: 1440, height: 1100, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      win.webContents.on('console-message', event => {
        const message = { platform, level: event.level, message: event.message };
        report.console.push(message);
        if (event.level === 'error') report.errors.push(message);
      });
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async selector => {
        for (let i = 0; i < 150 && !await js(`!!document.querySelector(${JSON.stringify(selector)})`); i++) await delay(20);
        if (!await js(`!!document.querySelector(${JSON.stringify(selector)})`)) throw Error('Missing '+selector+': '+await js('document.body.innerText'));
      };
      const click = async selector => { await wait(selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(90); };
      const capture = async name => {
        await js('document.fonts.ready'); await delay(50);
        const file = `${label}-${platform}-${win.getContentSize()[0]}-${name}.png`;
        if (screenshots) fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage()).toPNG());
        return file;
      };
      const close = async (name, selector, context = platform) => {
        await wait(selector);
        const styles = await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)}),s=getComputedStyle(n),p=getComputedStyle(n,'::before'),r=n.getBoundingClientRect();return {width:r.width,height:r.height,border:s.border,borderRadius:s.borderRadius,color:s.color,background:s.backgroundColor,before:{width:p.width,height:p.height,border:p.border,borderRadius:p.borderRadius,color:p.color,background:p.backgroundColor}}})()`);
        report.closes.push({ name, platform: context, width: win.getContentSize()[0], styles });
        await capture(`close-${name}-${context}`);
        if (screenshots) {
          const bounds = await js(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();const x=Math.max(0,Math.floor(r.x)-8),y=Math.max(0,Math.floor(r.y)-8);return{x,y,width:Math.min(innerWidth-x,Math.ceil(r.right)+8-x),height:Math.min(innerHeight-y,Math.ceil(r.bottom)+8-y)}})()`);
          fs.writeFileSync(path.join(output, `${label}-${context}-close-${name}-detail.png`), (await win.webContents.capturePage(bounds)).toPNG());
        }
      };
      const measure = async (sample, selector, file) => {
        const result = await js(`(()=>{
          const root=document.querySelector(${JSON.stringify(selector)});if(!root)throw Error('Missing measurement scope');
          const rect=n=>n.getBoundingClientRect().toJSON();
          const visibleRect=n=>{
            const r=rect(n),box={left:Math.max(0,r.left),top:Math.max(0,r.top),right:Math.min(innerWidth,r.right),bottom:Math.min(innerHeight,r.bottom)};
            for(let parent=n.parentElement;parent;parent=parent.parentElement){
              const s=getComputedStyle(parent),p=parent.getBoundingClientRect();
              if(['auto','scroll','hidden','clip'].includes(s.overflowX)){box.left=Math.max(box.left,p.left+parent.clientLeft);box.right=Math.min(box.right,p.left+parent.clientLeft+parent.clientWidth)}
              if(['auto','scroll','hidden','clip'].includes(s.overflowY)){box.top=Math.max(box.top,p.top+parent.clientTop);box.bottom=Math.min(box.bottom,p.top+parent.clientTop+parent.clientHeight)}
              if(parent.matches(':modal,:popover-open'))break;
            }
            return {...box,width:Math.max(0,box.right-box.left),height:Math.max(0,box.bottom-box.top)};
          };
          const textBoxes=n=>{const walker=document.createTreeWalker(n,NodeFilter.SHOW_TEXT),boxes=[];let text;while(text=walker.nextNode()){if(!text.textContent.trim()||!text.parentElement.checkVisibility())continue;const range=document.createRange();range.selectNodeContents(text);for(const r of range.getClientRects())if(r.width&&r.height)boxes.push(r.toJSON())}return boxes};
          const buttons=[...root.querySelectorAll('button')].filter(n=>n.checkVisibility()).map(n=>({text:n.getAttribute('aria-label')||n.textContent,role:n.getAttribute('role'),box:rect(n),visibleBox:visibleRect(n),textBoxes:textBoxes(n),font:getComputedStyle(n).fontSize,marker:n.dataset.uiControl,sharedDialogClose:n.matches('dialog.ui-dialog > .ui-dialog-heading > button.close-button')}));
          const rows=[...root.querySelectorAll('.window-setting-row')].filter(n=>n.checkVisibility()&&n.querySelector('[role=switch]')).map(n=>({description:rect(n.firstElementChild),switch:rect(n.querySelector('[role=switch]'))}));
          const aux=[...root.querySelectorAll('.profile-description,.window-setting-row p,.settings-measurements,.approval-card-meta')].map(n=>({text:n.textContent,font:parseFloat(getComputedStyle(n).fontSize),expected:parseFloat(getComputedStyle(n).getPropertyValue('--font-aux'))*parseFloat(getComputedStyle(document.documentElement).fontSize)}));
          return {box:rect(root),borderRadius:getComputedStyle(root).borderRadius,buttons,rows,aux,overflow:document.documentElement.scrollWidth>innerWidth,inspectorOpen:!!document.querySelector('.inspector-open'),sidebar:document.querySelector('.sidebar')?.getBoundingClientRect().width,inspector:document.querySelector('.right-inspector')?.getBoundingClientRect().width};
        })()`);
        report.samples.push({ platform, width: win.getContentSize()[0], sample, file, ...result });
      };
      for (const width of platform === 'desktop' ? [1440, 1100] : [390]) {
        win.setContentSize(width, 1100);
        for (const sample of ['tool', 'meeting', 'settings', ...platform === 'desktop' && width === 1440 ? ['history'] : [], ...platform === 'desktop' ? ['acp-effort'] : [], ...platform === 'mobile' ? ['agent-controls'] : []]) {
          await win.loadFile(path.join(scene, platform, 'app.html'), { query: { scene: sample } });
          const ready = platform === 'desktop' ? '[data-window=sample] .window-select' : '.mobile-window'; await wait(ready);
          if (sample === 'meeting') {
            const nav = platform === 'desktop' ? '.tabs button' : '.mobile-nav button';
            await js(`[...document.querySelectorAll(${JSON.stringify(nav)})].find(n=>n.textContent==='group').click()`); await delay(90);
            const row = platform === 'desktop' ? '.sidebar button.session' : '.mobile-group-row'; await wait(row);
            await js(`[...document.querySelectorAll(${JSON.stringify(row)})].find(n=>n.textContent.includes('工单群')).click()`); await delay(90);
            await wait('.meeting-request-card');
          } else await click(ready);
          if (platform === 'mobile') { await delay(200); await wait('.mnav-stage > .mnav-page:only-child'); await delay(300); }   // 365：进窗口有滑入转场（转场中守卫不吃第二下）；转场是两页并存，落完只剩一页
          if (platform === 'desktop' && width === 1100) await click('.inspector-toggle');
          if (sample === 'acp-effort') {
            await click('[data-choice="effort"]');
            await wait('.choice-popover[aria-label="推理档位列表"]');
            await measure(sample, '.selection-menus', await capture(sample));
          } else if (sample === 'settings') {
            if (platform === 'mobile') { await click('button[aria-label="窗口菜单"]'); await wait('[role="menuitem"]'); await js(`[...document.querySelectorAll('[role="menuitem"]')].find(n=>n.textContent==='窗口设置').click()`); }
            else await click('button[aria-label="窗口设置"]');
            await wait('.window-settings[open]');
            await js('Promise.all(document.querySelector(".window-settings").getAnimations().map(a=>a.finished)).then(()=>true)');   // 手机设置从底下滑上来，滑到一半量的盒子带浮点尘（43.9999）
            await measure('settings-model', '.window-settings', await capture('settings-top'));
            await click('#settings-tab-tools');
            await measure('settings-tools', '.window-settings', await capture('settings-tools'));
            await click('#settings-tab-session');
            await js('document.querySelector(".auto-wash-controls").scrollIntoView({block:"center"})');
            await measure('settings-window', '.window-settings', await capture('settings-wash'));
            await click('#settings-tab-wake');
            await click('[aria-labelledby="lifetick-label"]'); await wait('.window-settings [role=alert]');
            await js('document.querySelector(".settings-tab-pages").scrollTop=100000');
            if (width !== 1100) await close('settings', '.window-settings .close-button');
            await measure('settings-wake', '.window-settings', await capture('settings-error'));
          } else if (sample === 'history') {
            await click('button[aria-label="会话菜单"]');
            await js(`[...document.querySelectorAll('.popup button')].find(n=>n.textContent==='会话记录').click()`); await delay(90);
            await close('history', 'button[aria-label="关闭会话记录"]');
            await js('document.querySelector(".desktop").classList.add("mobile-shell")');
            await close('history', 'button[aria-label="关闭会话记录"]', 'mobile');
          } else if (sample === 'agent-controls') {
            await click('button[aria-label="查看小机状态"]'); await wait('.mobile-agent-buttons');
            if (platform === 'mobile') { await delay(200); await wait('.mnav-stage > .mnav-page:only-child'); await delay(300); }   // 365：进设备页也有滑入，转场中量到的盒子带浮点尘
            await measure(sample, '.mobile-agent-buttons', await capture(sample));
          } else {
            const selector = sample === 'meeting' ? '.meeting-request-card' : '.approval-card';
            await wait(selector); await measure(sample, selector, await capture(sample));
            if (platform === 'mobile') await measure(sample === 'meeting' ? 'MobileCrewHeader' : 'MobileApp', '.mobile-header', await capture(`${sample}-header`));
            if (platform === 'mobile' && sample === 'tool') await measure('MobileComposer', '.mobile-composer', await capture('composer'));
          }
        }
      }
      win.setContentSize(platform === 'mobile' ? 390 : 1100, 1100);
      for (const sample of ['rename', 'avatar', 'create', 'telegram', 'inspector', 'add-device', 'browser']) {
        await win.loadFile(path.join(scene, platform, 'probe.html'), { query: { scene: sample } });
        if (sample === 'browser') { await wait('.browser-addressbar'); await measure(sample, '.browser-addressbar', await capture(sample)); }
        else if (sample === 'add-device') { await wait('.device-dialog[open]'); await measure(sample, '.device-dialog', await capture(sample)); }
        else await close(sample, '.close-button');
      }
      if (label === 'after') {
        await win.loadFile(path.join(scene, platform, 'gallery.html')); await wait('#gallery-focus');
        win.webContents.debugger.attach('1.3');
        await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        const unfocused = await js('getComputedStyle(document.querySelector("#gallery-focus")).borderColor');
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await js('document.querySelector("#gallery-focus").focus()');
        report.gallery.push({ platform, unfocused, ...await js(`(()=>{const focus=document.querySelector('#gallery-focus');return{compact:document.querySelector('[data-size=compact]').getBoundingClientRect().height,regular:document.querySelector('[data-size=regular]').getBoundingClientRect().height,focusVisible:focus.matches(':focus-visible'),activeId:document.activeElement.id,documentFocused:document.hasFocus(),outline:getComputedStyle(focus).outlineStyle,shadow:getComputedStyle(focus).boxShadow,border:getComputedStyle(focus).borderColor,inputs:[...document.querySelectorAll('[data-ui-control=field]')].map(n=>({font:parseFloat(getComputedStyle(n).fontSize),invalid:n.getAttribute('aria-invalid'),description:n.getAttribute('aria-describedby')}))}})()`) });
        await capture('gallery-controls');
        await js('document.querySelector("#gallery-error").scrollIntoView({block:"center"})'); await capture('gallery-fields');
      }
      win.destroy(); win = null;
    }
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); if (win) win.destroy(); app.exit(report.error ? 1 : 0); }
};
