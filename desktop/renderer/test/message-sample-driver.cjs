const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const touchInput = require('./touch-input.cjs');
module.exports = async function ({ scene, output, label }) {
  const home = path.join(scene, 'home'), data = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(data); app.setPath('home', home); app.setPath('userData', data);
  assert.equal(app.getPath('home'), home); assert.equal(app.getPath('userData'), data);
  const report = { label, paths: { home: app.getPath('home'), userData: app.getPath('userData') }, samples: [], console: [] };
  app.on('window-all-closed', () => {}); await app.whenReady();
  let win;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    for (const platform of ['desktop', 'mobile']) {
      const width = platform === 'desktop' ? 1100 : 390;
      win = new BrowserWindow({ show: false, width, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      win.webContents.on('console-message', event => report.console.push({ platform, level: event.level, message: event.message }));
      win.setContentSize(width, 844); await win.loadFile(path.join(scene, platform, 'index.html'));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async selector => { for (let i = 0; i < 200; i++) { if (await js(`!!document.querySelector(${JSON.stringify(selector)})`)) return; await delay(25); } throw Error('missing ' + selector); };
      const click = async selector => { await wait(selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(70); };
      const waitMiddle = () => label === 'before' ? delay(70) : js(`new Promise((resolve,reject)=>{const end=performance.now()+5000;const frame=()=>{const animations=document.querySelector('.turn-process-items').getAnimations({subtree:true});if(animations.some(animation=>{const progress=animation.effect.getComputedTiming().progress;return progress>0&&progress<1})){resolve();return}if(performance.now()>=end){reject(Error('missing live process animation'));return}requestAnimationFrame(frame)};requestAnimationFrame(frame)})`);
      const snap = async name => {
        const file = `${label}-${platform}-${width}-${name}.png`; assert.equal(await js('innerWidth'), width);
        const process = await js('(()=>{const n=document.querySelector(".turn-process-group details");return n?{open:n.open,animations:n.querySelector(".turn-process-items").getAnimations({subtree:true}).length}:null})()');
        if (name.startsWith('open-') || name.startsWith('close-') || name.startsWith('reduce-')) {
          const expanded = ['open-middle','open-end','close-start','reduce-end'].includes(name) || (label === 'after' && name === 'close-middle');
          assert.equal(process.open, expanded, name + ' open state');
          if (label === 'after' && name.endsWith('-middle')) assert.ok(process.animations > 0, name + ' real animation frame');
          if (name.startsWith('reduce-') || name.endsWith('-end')) assert.equal(process.animations, 0, name + ' no animation');
        }
        fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage()).toPNG()); report.samples.push({ file, width, height: await js('innerHeight'), process });
      };
      if (platform === 'desktop') {
        await click('[data-sidebar-device=local] [data-window=sample] .window-select'); await click('.desktop:not([hidden]) .inspector-toggle');
        await wait('.desktop:not([hidden]) .right-inspector .board-view > .board-search');
      } else { await click('.mobile-window'); }
      await wait('.turn-process-summary'); await js('document.fonts.ready');
      win.webContents.debugger.attach('1.3');
      if (platform === 'mobile') {
        await win.webContents.debugger.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
        const touch = touchInput(win.webContents);
        const press = async (selector, edge) => {
          await js(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center'})`); await delay(100);
          const p = await js(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:${edge ? 'Math.min(innerWidth-12,r.right-2)' : 'r.left+25'},y:Math.max(100,Math.min(innerHeight-110,r.top+25))}})()`);
          await touch.start([p]); await delay(570); await touch.end(); await delay(40);
        };
        const selector = '.chat-message:nth-child(2) .message-markdown';
        await press(selector, false); await snap('message-menu');
        if (label === 'after') {
          assert.equal(await js('document.querySelector(".ui-context-menu")?.textContent'), '复制');
          await click('.ui-context-menu button'); await snap('copied');
          await delay(2100); await press(selector, true); await snap('edge-menu');
          await js('sampleFailure=true'); await click('.ui-context-menu button'); await snap('copy-failed'); await js('sampleFailure=false'); await delay(2100);
        } else { await press(selector, true); await snap('edge-menu'); }
      }
      await js('document.querySelector(".turn-process-summary").scrollIntoView({block:"center"})'); await delay(100);
      await snap('open-start');
      await js('document.querySelector(".turn-process-summary").click()'); await waitMiddle(); await snap('open-middle'); await delay(230); await snap('open-end');
      await snap('close-start'); await js('document.querySelector(".turn-process-summary").click()'); await waitMiddle(); await snap('close-middle'); await delay(230); await snap('close-end');
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await snap('reduce-start'); await js('document.querySelector(".turn-process-summary").click()'); await delay(30); await snap('reduce-end');
      if (platform === 'mobile') {
        await click('[aria-label="返回小机列表"]');
        await js('[...document.querySelectorAll(".mobile-nav button")].find(n=>n.textContent==="group").click()'); await delay(100);
        await js('[...document.querySelectorAll(".mobile-contact-card button")].find(n=>n.textContent.includes("样张家群")).click()');
        await wait('.home-message-text');
        const touch = touchInput(win.webContents);
        const p = await js('(()=>{const n=document.querySelector(".home-message-text");n.scrollIntoView({block:"center"});const r=n.getBoundingClientRect();return{x:r.left+20,y:Math.max(100,r.top+20)}})()');
        await delay(100); await touch.start([p]); await delay(570); await touch.end(); await snap('home-folded-menu');
      }
      win.destroy(); win = null;
    }
  } catch (error) { report.error = error.stack; }
  finally { if (win) win.destroy(); fs.writeFileSync(path.join(output, label + '-samples.json'), JSON.stringify(report, null, 2)); app.quit(); }
};
