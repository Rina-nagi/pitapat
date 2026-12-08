const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ runDir, output, label, platform, base }) {
  const home = path.join(runDir, 'home'), userData = path.join(runDir, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData); app.setPath('sessionData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData'), sessionData: app.getPath('sessionData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); assert.equal(paths.sessionData, userData);
  const report = { platform, label, paths, samples: [], console: [], errors: [] };
  const width = platform === 'mobile' ? 390 : 1100, height = platform === 'mobile' ? 844 : 900;
  const expected = label === 'before' ? ['梅', '远端鼠', '后端', '审计', '书记员'] : ['梅', '梅 · 壳子 · 正在做的线', '新鼠', '远端鼠', '后端', '审计', '书记员'];
  const selector = platform === 'mobile' ? '.mobile-mention-menu button' : '.mention-menu [role=menuitem]';
  const trigger = platform === 'mobile' ? '[aria-label="选择要@的成员"]' : '[aria-label="唤醒群成员"]';
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let win;
  app.on('window-all-closed', () => {});
  try {
    await app.whenReady();
    win = new BrowserWindow({ show: false, width, height, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.setContentSize(width, height);
    win.webContents.on('console-message', event => { const row = { level: event.level, message: event.message }; report.console.push(row); if (event.level === 'error') report.errors.push(row); });
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async condition => { for (let i = 0; i < 250; i++) { if (await js(condition)) return; await delay(20); } throw Error(`Missing ${condition}: ` + await js('document.body.innerText')); };
    const click = async query => { await wait(`!!document.querySelector(${JSON.stringify(query)})`); await js(`document.querySelector(${JSON.stringify(query)}).click()`); await delay(80); };
    const names = () => js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map(n=>n.lastElementChild.textContent)`);
    const snap = async name => {
      await js('document.fonts.ready'); await delay(80);
      const geometry = await js('({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth})');
      assert.deepEqual(geometry, { width, height, overflow: false });
      const file = `${label}-${platform}-${name}.png`; fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage()).toPNG());
      report.samples.push({ file, geometry, names: await names() }); console.log(file);
    };
    await win.loadURL(`${base}/${platform}/index.html`);
    await wait(platform === 'mobile' ? "!!document.querySelector('.mobile-nav')" : "!!document.querySelector('.desktop:not([hidden]) .tabs')");
    report.initialStorage = await js('window.rosterInitialStorage'); assert.deepEqual(report.initialStorage, { local: 0, session: 0 });
    if (platform === 'mobile') {
      await js("[...document.querySelectorAll('.mobile-nav button')].find(n=>n.textContent==='group').click()");
      await wait("[...document.querySelectorAll('.mobile-groups button')].some(n=>n.querySelector('strong')?.textContent==='样张家群')");
      await js("[...document.querySelectorAll('.mobile-groups button')].find(n=>n.querySelector('strong')?.textContent==='样张家群').click()");
      await wait("!!document.querySelector('.home-group') && !document.querySelector('.mnav-under')");
    } else {
      await js("[...document.querySelectorAll('.desktop:not([hidden]) .tabs button')].find(n=>n.textContent==='group').click()");
      await click('.home-sidebar-name'); await wait("!!document.querySelector('.home-group')");
    }
    await click(trigger); await wait(`document.querySelectorAll(${JSON.stringify(selector)}).length===${expected.length}`);
    report.names = await names(); assert.deepEqual(report.names, expected);
    await snap('menu');
    if (label === 'after') {
      await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.lastElementChild.textContent==='梅 · 壳子 · 正在做的线').click()`);
      await wait("document.querySelector('.home-group textarea')?.value==='@梅 · 壳子 · 正在做的线 '");
      report.inserted = await js("document.querySelector('.home-group textarea').value");
      await click(trigger);
      const response = await fetch(`${base}/sample/collect`, { method: 'POST' }); assert.equal(response.status, 200);
      await wait(`![...document.querySelectorAll(${JSON.stringify(selector)})].some(n=>n.lastElementChild.textContent==='梅 · 壳子 · 正在做的线')`);
      assert.deepEqual(await names(), expected.filter(name => name !== '梅 · 壳子 · 正在做的线'));
      assert.equal(await js("document.querySelector('.home-group textarea').value"), report.inserted);
      await snap('collected-live');
    }
    assert.deepEqual(report.errors, []);
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { fs.writeFileSync(path.join(output, `${label}-${platform}.json`), JSON.stringify(report, null, 2)); win?.destroy(); app.exit(report.error ? 1 : 0); }
};
