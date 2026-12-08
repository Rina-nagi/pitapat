const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const measureSideIdentity = require('./side-identity-measurement.cjs');
const checkSideIdentityBehavior = require('./side-identity-behavior.cjs');

module.exports = async function ({ scene, output, label, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData);
  assert.ok(paths.home.startsWith(scene + path.sep) && paths.userData.startsWith(scene + path.sep));
  console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], behaviors: [], console: [], errors: [] };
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
      win.webContents.debugger.attach('1.3');
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async selector => {
        for (let i = 0; i < 150; i++) { if (await js(`!!document.querySelector(${JSON.stringify(selector)})`)) return; await delay(20); }
        throw Error(`Missing ${selector}: ` + await js('document.body.innerText'));
      };
      const settled = async () => { await delay(350); await wait(':root:not(:has(.mnav-under))'); };
      const click = async selector => { await wait(selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await settled(); };
      const textClick = async (selector, text) => {
        await wait(selector);
        await js(`(()=>{const n=[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent.includes(${JSON.stringify(text)})||n.getAttribute('aria-label')===${JSON.stringify(text)});if(!n)throw Error('missing text target');n.click()})()`);
        await settled();
      };
      for (const width of platform === 'mobile' ? [390] : [1440, 1200]) {
        const height = platform === 'mobile' ? 844 : 1120;
        win.setContentSize(width, height); await win.loadFile(path.join(scene, platform, 'index.html'));
        console.log(`${platform}-${width}: document loaded, enabling AX`);
        await win.webContents.debugger.sendCommand('Accessibility.enable');
        console.log(`${platform}-${width}: AX ready`);
        const snap = async name => {
          await js('document.fonts.ready'); await delay(100);
          const context = `${platform}-${width}-${name}`;
          const measured = await measureSideIdentity(js);
          assert.deepEqual(measured.viewport, { width, height });
          const file = `${label}-${context}.png`;
          if (screenshots) fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage()).toPNG());
          const tree = await win.webContents.debugger.sendCommand('Accessibility.getFullAXTree');
          const ax = tree.nodes.filter(node => !node.ignored && ['button', 'group'].includes(node.role?.value)).map(node => ({ role: node.role.value, name: node.name?.value }));
          report.samples.push({ context, file: screenshots ? file : null, ...measured, ax }); console.log(context);
        };
        if (platform === 'desktop') {
          await wait('[data-sidebar-device=local] [data-window=sample]');
          await click('[data-sidebar-device=local] [data-window=sample] .window-select');
          await click('.desktop:not([hidden]) .inspector-toggle');
          await click('[data-sidebar-device=local] .collected-side-toggle');
          await wait('[data-sidebar-device=local] [data-window=sleep]');
          await wait('.desktop:not([hidden]) .right-inspector .board-view>.board-search:first-child input');
          await snap('sidebar-side-title');
          if (width === 1200) report.behaviors.push(await checkSideIdentityBehavior({ js, win, wait, click, delay }));
          await click('[data-sidebar-device=local] [data-window=primary] .window-select'); await snap('primary-title');
          await textClick('.desktop:not([hidden]) .tabs button', 'group');
          await click('.desktop:not([hidden]) .session:has(.home-sidebar-name)');
          await wait('.desktop:not([hidden]) [data-chat-message-id=home-side]'); await snap('home-group');
          await textClick('.desktop:not([hidden]) .tabs button', 'workspace');
          await click('[data-sidebar-device=local] [data-window=sample] .window-select');
          await js('sideIdentityFixture.long()'); await snap('long-side-title');
        } else {
          await wait('.mobile-window');
          if (await js("!!document.querySelector('.collected-side-toggle')")) await click('.collected-side-toggle');
          await snap('window-list');
          await click('.mobile-window[data-window=primary]'); await wait('.mobile-status-link'); await snap('primary-title');
          await click('[aria-label="返回小机列表"]');
          await textClick('.mobile-window', await js('sideIdentityFixture.names.side')); await wait('.mobile-status-link'); await snap('side-title');
          await click('[aria-label="返回小机列表"]');
          await textClick('.mobile-nav button', 'group');
          await textClick('.mobile-group-row', '样张家群');
          await wait('[data-chat-message-id=home-side]'); await snap('home-group');
          await win.loadFile(path.join(scene, platform, 'index.html')); await wait('.mobile-window');
          await js('sideIdentityFixture.long()');
          if (await js("!!document.querySelector('.collected-side-toggle')")) await click('.collected-side-toggle');
          await snap('long-window-list');
          await textClick('.mobile-window', await js('sideIdentityFixture.names.side'));
          await wait('.mobile-status-link'); await snap('long-side-title');
        }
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
