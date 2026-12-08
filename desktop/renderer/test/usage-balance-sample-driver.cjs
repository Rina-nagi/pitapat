const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { fileURLToPath } = require('node:url');
module.exports = async ({ home, bundle, output, scene, platform }) => {
  const userData = path.join(home, 'user-data'); fs.mkdirSync(userData);
  app.setPath('home', home); app.setPath('userData', userData);
  assert.equal(app.getPath('home'), home); assert.equal(app.getPath('userData'), userData);
  const report = { scene, platform, home: app.getPath('home'), userData: app.getPath('userData'), console: [], requests: [], errors: [], images: [] };
  let win;
  try {
    await app.whenReady();
    win = new BrowserWindow({ show: false, width: platform === 'mobile' ? 390 : 1100, height: platform === 'mobile' ? 844 : 1000, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      const allowed = details.url.startsWith('file:') && fileURLToPath(details.url).startsWith(bundle + path.sep) || details.url.startsWith('data:');
      report.requests.push({ url: details.url, allowed }); callback({ cancel: !allowed });
    });
    win.webContents.on('console-message', event => { const entry = { level: event.level, message: event.message }; report.console.push(entry); if (event.level === 'error') report.errors.push(entry); });
    const js = code => win.webContents.executeJavaScript(code, true), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const wait = async expression => { for (let i = 0; i < 200; i++) { if (await js(expression)) return; await delay(25); } throw Error(`Timed out: ${expression}\n${await js('document.body.innerText')}`); };
    const click = async label => { await wait(`[...document.querySelectorAll('button')].some(n=>n.textContent===${JSON.stringify(label)})`); await js(`[...document.querySelectorAll('button')].find(n=>n.textContent===${JSON.stringify(label)}).click()`); await delay(100); };
    const capture = async suffix => { await js('document.fonts.ready'); await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))'); await delay(250); const name = `${platform}-${scene}${suffix}.png`; fs.writeFileSync(path.join(output, name), (await win.webContents.capturePage()).toPNG()); report.images.push(name); };
    await win.loadFile(path.join(bundle, platform, 'app.html'), { query: { scene, platform } });
    report.storage = await js('({local:localStorage.length,session:sessionStorage.length})'); assert.deepEqual(report.storage, { local: 0, session: 0 }); assert.equal((await win.webContents.session.cookies.get({})).length, 0);
    await wait('!!document.querySelector(".usage-tabs")');
    if (scene.startsWith('subscription-')) {
      if (scene === 'subscription-models') await click('按型号');
      await wait('document.body.innerText.includes("53.3%")');
    } else {
      await click('API'); await wait('window.sampleRequests.some(route=>route.startsWith("/api/usage/balances"))');
      if (scene === 'loading') await wait('document.body.innerText.includes("正在读取这台设备的余额")');
      else await wait('!document.body.innerText.includes("正在读取这台设备的余额")');
      if (scene === 'many-after') await click('展开其余 2 家');
      if (scene === 'stale') { await click('再查一次'); await wait('document.body.innerText.includes("旧值，仅供参考")'); }
      if (scene === 'offline') { await js('window.sampleOffline()'); await wait('document.body.innerText.includes("设备离线")'); }
      if (['subscription', 'not-configured'].includes(scene)) await js('document.querySelector("details summary").click()');
    }
    await js('document.fonts.ready'); await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))'); await delay(250);
    report.measurements = await js(`(()=>{const root=document.querySelector('.device-usage'), scroller=document.querySelector('.mobile-page')||document.documentElement;return {width:innerWidth,height:innerHeight,root:root.getBoundingClientRect().toJSON(),overflow:scroller.scrollWidth>scroller.clientWidth,amounts:[...document.querySelectorAll('.usage-balance-amounts strong')].map(n=>({text:n.textContent,font:getComputedStyle(n).fontSize,box:n.getBoundingClientRect().toJSON()})),cards:[...document.querySelectorAll('.mobile-usage-group')].map(n=>({text:n.querySelector('h3').textContent,rate:n.querySelector('.usage-card-hit')?.textContent,box:n.getBoundingClientRect().toJSON()})),rows:[...document.querySelectorAll('.usage-balance-row')].map(n=>({provider:n.dataset.provider,status:n.dataset.status,box:n.getBoundingClientRect().toJSON()})),text:root.innerText,reads:window.sampleRequests}})()`);
    assert.equal(report.measurements.overflow, false, 'no horizontal scrolling');
    if (scene.startsWith('subscription-')) { assert.match(report.measurements.text, /53.3%/); assert.doesNotMatch(report.measurements.text, /60.0%/); }
    if (scene === 'many-before') assert.equal(report.measurements.rows.length, 4);
    if (scene === 'many-after') assert.equal(report.measurements.rows.length, 6);
    await capture('');
    if (platform === 'mobile' && scene.startsWith('subscription-')) { await js('document.querySelector(".mobile-usage-group:last-child").scrollIntoView({block:"center"})'); await capture('-total'); }
    assert.equal(report.requests.filter(request => !request.allowed).length, 0, 'no outside requests'); assert.deepEqual(report.errors, [], 'no console errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { fs.writeFileSync(path.join(output, `${platform}-${scene}.json`), JSON.stringify(report, null, 2)); if (win) win.destroy(); app.exit(report.error ? 1 : 0); }
};
