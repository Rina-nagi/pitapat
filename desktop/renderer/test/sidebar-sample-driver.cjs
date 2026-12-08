const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const inspectSidebar = require('./sidebar-layout-checks.cjs');
const inspectSidebarContrast = require('./sidebar-contrast-checks.cjs');
const inspectSidebarGroups = require('./sidebar-group-checks.cjs');

module.exports = async function ({ scene, output, label, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData);
  assert.ok(paths.home.startsWith(scene + path.sep) && paths.userData.startsWith(scene + path.sep));
  console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], layouts: [], contrasts: [], console: [], errors: [] };
  app.on('window-all-closed', () => {}); await app.whenReady();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let win;
  try {
    for (const platform of ['desktop', 'mobile']) {
      win = new BrowserWindow({ show: false, width: 1440, height: 1120, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      win.webContents.on('console-message', event => {
        const message = { platform, level: event.level, message: event.message }; report.console.push(message);
        if (event.level === 'error') report.errors.push(message);
      });
      const js = code => win.webContents.executeJavaScript(code, true);
      const waitFor = async (condition, description) => {
        for (let i = 0; i < 150; i++) { if (await js(condition)) return; await delay(20); }
        throw Error(`Missing ${description}: ` + await js('document.body.innerText'));
      };
      const wait = selector => waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, selector);
      const click = async selector => { await wait(selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(70); };
      const resize = async (w, h) => { win.setContentSize(w, h); for (let i = 0; i < 100; i++) { if (await js(`innerWidth===${w}&&innerHeight===${h}`)) return; await delay(20); } throw Error(`窗口没到 ${w}x${h}: ` + await js('[innerWidth,innerHeight]')); };
      for (const width of platform === 'mobile' ? [390] : [1440, 1200]) {
        win.setContentSize(width, platform === 'mobile' ? 844 : 1120); await win.loadFile(path.join(scene, platform, 'index.html')); await resize(width, platform === 'mobile' ? 844 : 1120);
        if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach('1.3');
        await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        const snap = async name => {
          await js('document.fonts.ready'); await delay(50);
          const context = `${platform}-${width}-${name}`;
          await inspectSidebar(js, report, context);
          await inspectSidebarContrast(js, report, context);
          await inspectSidebarGroups(js, report, context);
          const file = `${label}-${context}.png`;
          if (screenshots) fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage()).toPNG());
          report.samples.push({ context, file: screenshots ? file : null }); console.log(context);
        };
        if (platform === 'mobile') {
          await wait('.mobile-window');
          await snap('window-list-closed');
          if (await js("!!document.querySelector('.collected-side-toggle')")) await click('.collected-side-toggle');
          await snap('window-list-open');
          await js(`(()=>{const n=[...document.querySelectorAll('.mobile-window')].find(n=>n.textContent.includes('很长的副窗工作名字'));if(!n)throw Error('missing mobile sample row');n.click()})()`);
          await js(`sidebarFixture.wash('start',true,'home')`); await waitFor(`[...document.querySelectorAll('.session-separator')].some(n=>n.textContent==='— 自动洗脸中… —')`, 'mobile auto wash line'); await waitFor('document.getAnimations().every(a=>a.playState!=="running")', 'mobile transition end'); await snap('wash-auto-start');
          await js(`sidebarFixture.wash('fallback',false,'home')`);
          await click('button[aria-label="返回小机列表"]'); await waitFor('document.getAnimations().every(a=>a.playState!=="running")', 'mobile transition end'); await wait('.mobile-window');
          await js(`(()=>{const n=[...document.querySelectorAll('.mobile-window')].find(n=>n.textContent.includes('登录过期样张鼠'));if(!n)throw Error('missing mobile expiry row');n.click()})()`);
          await wait('.login-expiry-banner.is-mobile .login-expiry-help');
          await snap('login-expiry');
          continue;
        }
        await wait('[data-sidebar-device=local] [data-window=sample]');
        await click('[data-sidebar-device=local] [data-window=sample] .window-select');
        await click('.desktop:not([hidden]) .inspector-toggle');
        await click('[data-sidebar-device=local] .collected-side-toggle');
        await wait('[data-sidebar-device=local] [data-window=sleep]');
        await wait('.desktop:not([hidden]) .right-inspector .board-view>.board-search:first-child input');
        await js(`document.querySelector('[data-sidebar-device=local] .workspace-toggle').focus()`);
        await snap('sidebar-inspector');
        const point = await js("(()=>{const r=document.querySelector('[data-sidebar-device=local] [data-window=sample] .window-status').getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()");
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point, button: 'none', clickCount: 0 }); await delay(100);
        await snap('sidebar-status-hover');
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: width - 10, y: 10, button: 'none', clickCount: 0 });
        await js("document.querySelector('[data-sidebar-device=local] [data-window=sample] .editable-avatar').focus()");
        for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await delay(70);
        await snap('sidebar-status-focus');
        await js("document.querySelector('[data-sidebar-device=local] .workspace-toggle').focus()");
        if (width === 1200) { await resize(width, 760); await snap('sidebar-inspector-short'); await resize(width, 1120); }
        await click('.desktop:not([hidden]) .identity-name .name-pencil');
        await js(`(()=>{const input=document.querySelector('.desktop:not([hidden]) .identity-name input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'');input.dispatchEvent(new Event('input',{bubbles:true}))})()`);
        await click('.desktop:not([hidden]) .identity-name .name-save');
        await wait('.desktop:not([hidden]) .identity-name [role=alert]'); await snap('identity-edit-error');
        await click('.desktop:not([hidden]) .identity-name .name-cancel');
        await click('.desktop:not([hidden]) .right-inspector .order-card-open');
        await wait('.desktop:not([hidden]) .right-inspector .order-detail-meta');
        await snap('inspector-detail');
        const body = await js(`(()=>{const n=document.querySelector('.desktop:not([hidden]) .right-inspector .order-detail .document-markdown');return{quote:!!n.querySelector('blockquote'),code:!!n.querySelector('code'),links:n.querySelectorAll('a[href]').length,text:n.textContent}})()`);
        assert.deepEqual({ quote: body.quote, code: body.code, links: body.links }, { quote: true, code: true, links: 0 }, '工单正文按文档渲染：引用和行内代码成形，链接不带 href');
        assert.ok(!/[>`]/.test(body.text), '工单正文不露出 > 和 `：' + body.text);
        await click('.desktop:not([hidden]) .right-inspector [aria-label="回到工单列表"]');
        await js(`(()=>{const n=[...document.querySelectorAll('.desktop:not([hidden]) .tabs button')].find(n=>n.textContent==='group');n.click()})()`); await delay(70);
        await wait('.desktop:not([hidden]) .home-unread');
        await snap('group-unread');
        if (width === 1200) { await resize(width, 760); await snap('group-unread-short'); await resize(width, 1120); }
        await js(`(()=>{const n=[...document.querySelectorAll('.desktop:not([hidden]) .tabs button')].find(n=>n.textContent==='project');n.click()})()`); await wait('.desktop:not([hidden]) .project-sidebar'); await snap('project');
        await js(`(()=>{const n=[...document.querySelectorAll('.desktop:not([hidden]) .tabs button')].find(n=>n.textContent==='workspace');n.click()})()`); await delay(70);
        await click('[data-sidebar-device=local] .collected-side-toggle');
        await click('[data-sidebar-device=local] [data-window=sleep] .window-select');
        await wait('.desktop:not([hidden]) .composer-stack textarea');
        await snap('collected-notice');
        await click('[data-sidebar-device=local] [data-window=sample] .window-select');
        for (const phase of ['start', 'fallback', 'unknown']) {
          await js(`sidebarFixture.wash(${JSON.stringify(phase)})`); await wait(`.wash-${phase}`); await snap(`wash-${phase}`);
        }
        await js(`sidebarFixture.wash('start',true)`); await waitFor(`[...document.querySelectorAll('.desktop:not([hidden]) .session-separator')].some(n=>n.textContent==='— 自动洗脸中… —')`, 'desktop auto wash line'); await snap('wash-auto-start');
        await js(`sidebarFixture.wash('unknown')`);
        await click('[data-sidebar-device=local] [data-window=expired] .window-select');
        await wait('.login-expiry-banner'); await snap('login-expiry');
        await click('.desktop:not([hidden]) [aria-label="切换到终端"]');
        await wait('.terminal-board .login-expiry-banner'); await snap('terminal-login-expiry');
        await click('.desktop:not([hidden]) [aria-label="回到对话"]');
        await click('.desktop:not([hidden]) [aria-label="打开浏览器"]');
        await wait('.browser-start > [role=status]'); await snap('browser-empty');
        await js(`showSidebarProbe('file')`); await wait('.side-panel-start > [role=status]'); await snap('file-empty');
        await js(`showSidebarProbe('logs')`); await wait('.device-log-filters [aria-label="筛选日志来源"]'); await wait('.device-log-row'); await snap('device-logs');
        await js('closeSidebarProbe()');
      }
      win.destroy(); win = null;
    }
    assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
  } catch (error) { report.error = error.stack; console.error(error); }
  finally {
    fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2));
    win?.destroy(); app.exit(report.error ? 1 : 0);
  }
};
