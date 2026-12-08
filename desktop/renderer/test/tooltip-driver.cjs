const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

const top = selector => `.desktop:not([hidden]) ${selector}`;
const targets = {
  hover: [
    ['side-window', '[data-sidebar-device=local] [data-window=sample] .window-select'],
    ['workspace-settings', '[data-sidebar-device=local] [aria-label="设置小桌子 · Workspace工作区"]', '[data-sidebar-device=local] [data-room=desk] .workspace-toggle'],
    ['new-window', '[data-sidebar-device=local] [aria-label="在小桌子 · Workspace新建窗口"]', '[data-sidebar-device=local] [data-room=desk] .workspace-toggle'],
    ['global-settings', top('[aria-label="全局设置"]')],
    ['sidebar-add', top('.sidebar-add')],
    ['todo', top('.todo-panel-trigger')],
    ['browser', top('.header-actions [aria-label="打开浏览器"]')],
    ['terminal', top('[aria-label="切换到终端"]')],
    ['telegram', top('[aria-label="配对手机"]')],
    ['window-settings', top('[aria-label="窗口设置"]')],
    ['session-menu', top('[aria-label="会话菜单"]')],
    ['inspector', top('.inspector-toggle')],
  ],
  edge: [
    ['inspector', top('.inspector-toggle')],
    ['side-window', '[data-sidebar-device=local] [data-window=sample] .window-select'],
  ],
  footer: [],
  keyboard: [
    ['side-window', '[data-sidebar-device=local] [data-window=sample] .window-select'],
    ['global-settings', top('[aria-label="全局设置"]')],
  ],
};

module.exports = async function ({ scene, storage, output, width, height, sample, screenshots }) {
  const home = path.join(storage, 'native-home'), userData = path.join(storage, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const report = { width, height, sample, console: [], hovers: [] };
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  await app.whenReady();
  let win;
  try {
    win = new BrowserWindow({ show: false, width, height, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.setContentSize(width, height);
    win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
    const js = code => win.webContents.executeJavaScript(code, true);
    const frame = () => js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const wait = async selector => {
      for (let i = 0; i < 150; i++) { if (await js(`!!document.querySelector(${JSON.stringify(selector)})`)) return; await delay(20); }
      throw Error('Missing ' + selector);
    };
    const input = (method, params) => win.webContents.debugger.sendCommand(method, params);
    const shoot = async name => { if (screenshots) fs.writeFileSync(path.join(output, `${width}x${height}-${sample}-${name}.png`), (await win.webContents.capturePage()).toPNG()); };
    const openTip = () => js(`(()=>{const tip=document.querySelector('.ui-tooltip:popover-open');if(!tip)return null;const style=getComputedStyle(tip);return {text:tip.textContent,rect:tip.getBoundingClientRect().toJSON(),background:style.backgroundColor,ink:style.color,id:tip.id}})()`);
    await win.loadFile(path.join(scene, 'desktop/index.html'));
    win.webContents.debugger.attach('1.3'); await input('Emulation.setFocusEmulationEnabled', { enabled: true });
    await wait('[data-sidebar-device=local] [data-window=sample] .window-select');
    await js(`document.querySelector('[data-sidebar-device=local] [data-window=sample] .window-select').click()`);
    await wait(top('.conversation-footer'));
    await js(`window.sidebarFixture.edit(data=>{data.agents.sample={...data.agents.sample,compactKind:'work'};data.sideWindows=data.sideWindows.map(item=>item.id==='sample'?{...item,displayName:'样张鼠 · 壳子 · 读接口不整份读：例外要卡严的样张线',mouseName:'样张鼠',side:{...item.side,parentThread:'壳子 · 读接口不整份读：例外要卡严的样张线'}}:item);data.rooms.sample={...data.rooms.sample,todo:{sessionId:'s',items:[{title:'读需求',status:'done'},{title:'写样张',status:'pending'}]}}})`);
    await wait(top('.todo-panel-trigger'));
    await js('document.fonts.ready'); await frame();
    const center = async selector => {
      const rect = await js(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().toJSON()`);
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    };
    for (const [name, selector, via] of targets[sample]) {
      if (via) { await input('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await center(via), button: 'none' }); await frame(); }
      await wait(selector);
      const anchor = await js(`(()=>{const node=document.querySelector(${JSON.stringify(selector)});return {rect:node.getBoundingClientRect().toJSON(),label:node.getAttribute('aria-label'),describedby:node.getAttribute('aria-describedby'),title:node.getAttribute('title')}})()`);
      await input('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await center(selector), button: 'none' });
      await frame();
      const tip = await openTip();
      await shoot(name);
      await input('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(width / 2), y: Math.round(height / 2), button: 'none' });
      await frame();
      report.hovers.push({ name, anchor, tip, closedAfterLeave: !await openTip() });
    }
    if (sample === 'edge') {
      report.keyboard = [];
      for (const [name, selector] of targets.keyboard) {
        for (let i = 0; i < 120 && !await js(`document.activeElement.matches(${JSON.stringify(selector)})`); i++) {
          for (const type of ['keyDown', 'keyUp']) await input('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
          await delay(10);
        }
        await frame();
        const tip = await openTip();
        const status = await js(`({description:document.activeElement.getAttribute('aria-description'),open:document.querySelectorAll('.ui-tooltip:popover-open').length,anchor:document.activeElement.getBoundingClientRect().toJSON(),dot:document.activeElement.closest('.window-row')?.querySelector('.window-status')?.getBoundingClientRect().toJSON()})`);
        await shoot(`keyboard-${name}`);
        for (const type of ['keyDown', 'keyUp']) await input('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await frame();
        report.keyboard.push({ name, focused: await js(`document.activeElement.matches(${JSON.stringify(selector + ':focus-visible')})`), tip, status, closedAfterEscape: !await openTip() });
      }
    }
    if (sample === 'footer') {
      Object.assign(report, await js(`(()=>{
        const root=document.querySelector('.desktop:not([hidden])'),rect=n=>n.getBoundingClientRect().toJSON();
        const footer=root.querySelector('.conversation-footer'),button=root.querySelector('.session-actions button');
        return {footer:rect(footer),button:rect(button),buttonText:button.textContent,buttonLabel:button.getAttribute('aria-label'),buttonTitle:button.getAttribute('title'),usage:[...root.querySelectorAll('.conversation-footer>:not(.session-actions)')].map(rect),overflow:document.documentElement.scrollWidth>innerWidth};
      })()`));
      await shoot('footer');
      await js(`document.querySelector('.desktop:not([hidden]) .session-actions button').click()`);
      await wait('dialog[open]');
      report.dialog = await js(`document.querySelector('dialog[open]').innerText`);
      await shoot('dialog');
    }
    report.alerts = await js(`[...document.querySelectorAll('.desktop:not([hidden]) [role=alert]')].map(n=>n.textContent)`);
    assert.equal(report.console.some(item => item.level === 'error' || item.level === 3), false, JSON.stringify(report.console));
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally {
    fs.writeFileSync(path.join(output, `${width}x${height}-${sample}.json`), JSON.stringify(report, null, 2));
    win?.destroy(); app.exit(report.error ? 1 : 0);
  }
};
