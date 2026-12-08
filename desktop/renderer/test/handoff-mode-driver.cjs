const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = async ({ runtime, buildDir, output, scene }) => {
  const home = path.join(runtime, 'home'), userData = path.join(runtime, 'user-data');
  fs.mkdirSync(userData); assert.deepEqual(fs.readdirSync(userData), []);
  app.setPath('home', home); app.setPath('appData', path.join(home, 'app-data')); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); assert.equal(process.env.HOME, home);
  const report = { scene, paths, console: [] };
  let win;
  try {
    await app.whenReady();
    const mobile = scene === 'mobile-settings', width = mobile ? 390 : 1280, height = mobile ? 844 : 1000;
    win = new BrowserWindow({ show: false, width, height, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.setContentSize(width, height);
    win.webContents.on('console-message', event => { if (event.level === 'error') report.console.push(event.message); });
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async condition => { for (let i = 0; i < 160; i++) { if (await js(condition)) return; await new Promise(resolve => setTimeout(resolve, 25)); } throw Error('Not ready: ' + condition + ': ' + await js('document.body.innerText')); };
    await win.loadFile(path.join(buildDir, 'app.html'), { query: { scene } });
    await wait('!!document.querySelector(".handoff-mode-selector input:not(:disabled)")');
    if (scene.endsWith('-settings')) await js('document.querySelector("#settings-tab-session").click()');
    report.storageBefore = await js('window.storageBefore'); assert.equal(report.storageBefore, 0);
    await js('document.fonts.ready');
    await js('document.querySelector(".handoff-mode-selector").scrollIntoView({block:"center"})');
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    report.geometry = await js(`(() => {
      const group = document.querySelector('.handoff-mode-selector'), rect = node => { const value = node.getBoundingClientRect(); return { x: value.x, y: value.y, right: value.right, bottom: value.bottom, width: value.width, height: value.height }; };
      const probe = document.createElement('span'); probe.style.fontSize = 'var(--font-aux)'; group.appendChild(probe); const aux = parseFloat(getComputedStyle(probe).fontSize); probe.remove();
      return { width: innerWidth, height: innerHeight, group: rect(group), aux, hints: [...group.querySelectorAll('.handoff-mode-hint')].map(node => ({ text: node.textContent, font: parseFloat(getComputedStyle(node).fontSize), ...rect(node) })), options: [...group.querySelectorAll('label')].map(node => ({ ...rect(node), checked: node.querySelector('input').checked })), overflow: document.documentElement.scrollWidth > innerWidth };
    })()`);
    assert.equal(report.geometry.width, width); assert.equal(report.geometry.height, height); assert.equal(report.geometry.overflow, false);
    assert.equal(report.geometry.hints.length, 3);
    for (const hint of report.geometry.hints) { assert.ok(hint.font >= report.geometry.aux); assert.ok(hint.x >= 0 && hint.right <= width); assert.ok(hint.y >= 0 && hint.bottom <= height); }
    if (mobile) for (const option of report.geometry.options) assert.ok(option.height >= 44);
    fs.writeFileSync(path.join(output, scene + '.png'), (await win.webContents.capturePage()).toPNG());
    if (scene === 'onboarding') {
      await js('document.querySelector("input[value=\\"work-companion\\"]").click()');
      assert.equal(await js('handoffSample.record().compactKind'), 'work-companion');
      await js('[...document.querySelectorAll("button")].find(node=>node.textContent==="建立主窗").click()');
      await wait('handoffSample.ready === true');
      report.createdMode = await js('handoffSample.mode()'); assert.equal(report.createdMode, 'work-companion');
      report.requests = await js('handoffSample.calls');
    }
    assert.deepEqual(report.console, []);
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally {
    fs.writeFileSync(path.join(output, scene + '.json'), JSON.stringify(report, null, 2));
    if (win && !win.isDestroyed()) win.destroy(); app.exit(process.exitCode || 0);
  }
};
