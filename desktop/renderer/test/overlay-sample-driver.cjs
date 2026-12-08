const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { measureOverlay, assertOverlayLayout } = require('./overlay-layout-checks.cjs');
const behaviorChecks = require('./overlay-behavior-checks.cjs');

module.exports = async function ({ scene, output, label, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData);
  assert.ok(paths.home.startsWith(scene + path.sep) && paths.userData.startsWith(scene + path.sep));
  console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], behaviors: [], console: [], errors: [] };
  const progress = step => { fs.appendFileSync(path.join(output, `${label}-progress.log`), step + '\n'); };
  app.on('window-all-closed', () => {}); await app.whenReady();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const scope = '#overlay-fixture :is(dialog[open],[role=dialog])';
  let win;
  try {
    for (const platform of ['desktop', 'mobile']) {
      win = new BrowserWindow({ show: false, width: 1440, height: 1000, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      win.webContents.on('console-message', event => {
        const message = { platform, level: event.level, message: event.message }; report.console.push(message);
        if (event.level === 'error') report.errors.push(message);
      });
      const js = code => win.webContents.executeJavaScript(code, true);
      const waitFor = async (condition, description) => {
        for (let i = 0; i < 150; i++) { if (await js(condition)) return; await delay(20); }
        throw Error(`Missing ${description}: ` + await js('JSON.stringify({focus:{tag:document.activeElement.tagName,class:document.activeElement.className,text:document.activeElement.textContent.slice(0,100)},focused:document.hasFocus(),body:document.body.innerText})'));
      };
      const wait = selector => waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, selector);
      const point = async (x, y, button = 'left') => {
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 });
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 }); await delay(45);
      };
      const click = async (selector, button = 'left') => {
        await wait(selector);
        const position = await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});n.scrollIntoView({block:'nearest'});const r=n.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
        await point(position.x, position.y, button);
      };
      const key = async (key, modifiers = 0) => {
        const codes = { Escape: 27, Enter: 13, Backspace: 8, ArrowDown: 40, ArrowUp: 38, Home: 36, End: 35, F10: 121, ContextMenu: 93 };
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: codes[key], modifiers, ...key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {} });
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: codes[key], modifiers }); await delay(45);
      };
      const fill = async (selector, value) => {
        await wait(selector); await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});n.focus();n.select()})()`);
        await key('Backspace'); if (value) await win.webContents.debugger.sendCommand('Input.insertText', { text: value }); await delay(45);
        assert.equal(await js(`document.querySelector(${JSON.stringify(selector)}).value`), value, 'native input readback');
      };
      const mount = async (kind, options = '{}') => {
        await js('window.clearOverlay()'); await delay(30);
        await js(`(()=>{const opener=document.querySelector(${JSON.stringify(platform === 'desktop' ? '[data-window=sample] .window-select' : '.mobile-back')});opener?.focus();window.overlayOpener=document.activeElement;window.mountOverlay(${JSON.stringify(kind)},${options})})()`); await delay(45);
        if (kind.endsWith('-menu')) await wait('#overlay-fixture [role=menu]');
        else await wait(scope);
        if (kind === 'project-create') await waitFor('document.querySelector("#overlay-fixture input[aria-label=单号前缀]")?.value==="SP"', 'project prefix suggestion');
        if (kind === 'ask-reply') await waitFor('document.querySelector("#overlay-fixture select")?.value==="sample"', 'reply recipients');
      };
      const submit = async kind => {
        if (kind === 'rename') await fill(`${scope} input`, '新的示例名字');
        if (kind === 'ask-reply') { await fill(`${scope} textarea`, '先做加入项目这一页，确认后再继续。'); await click(`${scope} .ask-reply-send`); }
        else await js(`(()=>{const n=document.querySelector(${JSON.stringify(scope)}),form=n.querySelector('form');if(form)form.requestSubmit();else [...n.querySelectorAll('button')].at(-1).click()})()`);
        await waitFor('window.overlayState.writes.length===1', kind + ' pending write'); await delay(45);
      };
      const prepare = async () => {
        progress(`${platform} ${win.getContentSize()[0]} loading`);
        await win.loadFile(path.join(scene, platform, 'index.html'));
        progress(`${platform} ${win.getContentSize()[0]} loaded`);
        if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach('1.3');
        await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        progress(`${platform} ${win.getContentSize()[0]} focus emulated`);
        const ready = platform === 'desktop' ? '[data-window=sample] .window-select' : '.mobile-window'; await wait(ready); await click(ready);
        await waitFor('typeof window.mountOverlay==="function"', 'overlay fixture module');
        if (platform === 'desktop' && !await js('!!document.querySelector(".inspector-open")')) await click('.inspector-toggle');
        if (platform === 'desktop') assert.ok(await js('!!document.querySelector(".inspector-open")'), 'desktop sample has both sidebars');
      };
      const capture = async (sample, selector) => {
        await js('document.fonts.ready'); await delay(40);
        const measurement = await js(`(${measureOverlay.toString()})(${JSON.stringify(selector)})`);
        const { box, viewport } = measurement;
        assert.ok(box.width > 0 && box.height > 0 && box.left >= 0 && box.top >= 0 && box.right <= viewport.width && box.bottom <= viewport.height, `${label} ${sample}: source overlay is visible and wholly inside viewport: ${JSON.stringify(box)}`);
        const file = `${label}-${platform}-${win.getContentSize()[0]}-${sample}.png`, focus = file.replace('.png', '-focus.png');
        if (screenshots) {
          fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage()).toPNG());
          const r = measurement.box, x = Math.max(0, Math.floor(r.x) - 12), y = Math.max(0, Math.floor(r.y) - 12);
          const bounds = { x, y, width: Math.min(measurement.viewport.width - x, Math.ceil(r.right) + 12 - x), height: Math.min(measurement.viewport.height - y, Math.ceil(r.bottom) + 12 - y) };
          fs.writeFileSync(path.join(output, focus), (await win.webContents.capturePage(bounds)).toPNG());
        }
        report.samples.push({ platform, width: win.getContentSize()[0], sample, file, focus, ...measurement });
        if (label === 'after') assertOverlayLayout(measurement, `${platform} ${win.getContentSize()[0]} ${sample}`);
        if (platform === 'desktop') assert.ok(measurement.inspectorOpen && measurement.sidebar > 0 && measurement.inspector > 0, 'sample sidebars are visible');
        console.log(file);
      };
      for (const width of platform === 'desktop' ? [1440, 1200] : [390]) {
        win.setContentSize(width, 1000); await prepare();
        const kinds = platform === 'desktop' ? ['rename', 'archive', 'project-create', 'project-edit', 'project-archive', 'meeting-edit', 'meeting-reject', 'ask-reply'] : ['meeting-edit', 'meeting-reject'];
        for (const kind of kinds) {
          progress(`${platform} ${width} ${kind}`);
          await mount(kind, kind === 'archive' ? '({busy:true})' : '{}');
          if (kind === 'rename') { await fill(`${scope} input`, ''); await js(`document.querySelector(${JSON.stringify(`${scope} form`)}).requestSubmit()`); await waitFor(`document.querySelector(${JSON.stringify(scope)}).textContent.includes('名字还没有写好。')`, 'rename validation'); }
          if (kind === 'ask-reply') await submit(kind);
          assert.equal(await js(`document.querySelectorAll(${JSON.stringify(`${scope} .close-button`)}).length`), kind === 'rename' ? 1 : 0, 'only the original close button is present');
          await capture(kind, scope); await js('window.clearOverlay()'); await delay(40);
        }
        if (platform === 'desktop') {
          await click('[data-window=sample] .window-select', 'right'); await wait('[role=menu]:popover-open');
          await capture('window-menu', '[role=menu]:popover-open'); await click('[role=menu]:popover-open button'); await wait('.rename-dialog[open]');
          assert.equal(await js('document.querySelectorAll("[role=menu]:popover-open").length'), 0, 'menu gone before rename sample');
          await capture('menu-to-rename', '.rename-dialog[open]'); await key('Escape');
          await js(`[...document.querySelectorAll('.tabs button')].find(n=>n.textContent==='group').click()`); await delay(60); await wait('.sidebar button.session');
          await js(`[...document.querySelectorAll('.sidebar button.session')].find(n=>n.textContent.includes('工单群')).click()`); await wait('.group-member-label');
          await js(`document.querySelector('.group-member-label').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:innerWidth-1,clientY:160}))`); await wait('[role=menu]:popover-open');
          await capture('group-menu', '[role=menu]:popover-open'); await key('Escape');
        }
      }
      if (platform === 'desktop') {
        win.setContentSize(1440, 1000); await prepare();
        progress('desktop behavior matrix');
        await behaviorChecks({ win, js, delay, wait, click, point, key, fill, mount, submit, scope, label, report });
        if (label === 'after') {
          win.setContentSize(1100, 520); await mount('ask-reply', '({long:true})');
          const measurement = await js(`(${measureOverlay.toString()})(${JSON.stringify(scope)})`);
          assertOverlayLayout(measurement, 'long reply at 1100');
          assert.ok(measurement.body.scrollHeight > measurement.body.clientHeight && measurement.body.overflow === 'auto', 'only the dialog middle scrolls');
          const before = await js(`(()=>{const n=document.querySelector(${JSON.stringify(scope)});return{heading:n.querySelector('h2').getBoundingClientRect().top,footer:n.querySelector('footer').getBoundingClientRect().top}})()`);
          await js(`document.querySelector(${JSON.stringify(`${scope} .ui-dialog-body`)}).scrollTop=10000`);
          const after = await js(`(()=>{const n=document.querySelector(${JSON.stringify(scope)});return{heading:n.querySelector('h2').getBoundingClientRect().top,footer:n.querySelector('footer').getBoundingClientRect().top}})()`);
          assert.deepEqual(after, before, 'middle scroll leaves title and actions fixed');
          report.behaviors.push({ id: 'long dialog only scrolls its middle', provenance: '新', passed: true, measurement });
        }
      }
      win.destroy(); win = null;
    }
    assert.deepEqual(report.errors, [], 'real renderer Console errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); if (win) win.destroy(); app.exit(report.error ? 1 : 0); }
};
