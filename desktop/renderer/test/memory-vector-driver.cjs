const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ scene, storage, output, width, height, sample, inventedKey }) {
  const home = path.join(storage, 'native-home'), userData = path.join(storage, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { width, height, sample, paths, console: [] }, delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  await app.whenReady(); let win;
  try {
    win = new BrowserWindow({ show: false, width, height, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.setContentSize(width, height);
    win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async (code, label) => { for (let i = 0; i < 200; i++) { if (await js(code)) return; await delay(25); } throw Error('Missing ' + label); };
    const clickText = async (selector, label) => {
      await wait(`(()=>{const n=[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent.trim()===${JSON.stringify(label)}&&!n.disabled);if(!n)return false;n.click();return true;})()`, label); await delay(80);
    };
    await win.loadFile(path.join(scene, 'index.html'), { query: { scene: sample } });
    win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (sample !== 'onboarding') {
      await wait(`!![...document.querySelectorAll('.dashboard-card')].find(n=>n.querySelector('h2')?.textContent==='记忆库')`, 'memory dashboard');
      await js(`[...document.querySelectorAll('.dashboard-card')].find(n=>n.querySelector('h2')?.textContent==='记忆库').click()`);
      await clickText('.memory-library>.ui-segmented button', '向量 key');
    }
    await wait(`!!document.querySelector('.memory-vector-settings input[type=password]')`, 'vector form');
    report.initialStorage = await js('window.vectorInitialStorage'); assert.deepEqual(report.initialStorage, { local: 0, session: 0 });
    if (['testing', 'unauthorized', 'unreachable', 'timeout', 'bad_response'].includes(sample)) {
      await js(`document.querySelector('.memory-vector-settings input[type=password]').focus()`); await win.webContents.insertText(inventedKey);
      await clickText('.memory-vector-settings button', '测试并保存');
      await wait(sample === 'testing' ? `document.querySelector('.memory-vector-settings').textContent.includes('正在测试向量和重排')` : `!!document.querySelector('.memory-vector-settings [role=alert]')`, sample);
    } else if (sample === 'advanced') await clickText('.memory-vector-settings button', '高级');
    else if (sample === 'delete') { await clickText('.memory-vector-settings button', '删掉'); await wait(`!!document.querySelector('dialog[open]')`, 'delete confirmation'); }
    await js('document.fonts.ready'); await delay(100);
    Object.assign(report, await js(`(()=>{
      const page=document.querySelector('.memory-library')||document.querySelector('.onboarding'),form=page.querySelector('.memory-vector-settings'),dialog=document.querySelector('dialog[open]');
      const rect=n=>n.getBoundingClientRect(),box=rect(page),root=dialog||page,inside=n=>{const r=rect(n);return r.width>0&&r.height>0&&r.top>=0&&r.bottom<=innerHeight};
      const disabledButtons=[...root.querySelectorAll('button')].filter(n=>inside(n)&&n.disabled).length;
      const buttons=[...root.querySelectorAll('button')].filter(n=>inside(n)&&!n.disabled).map(n=>{const r=rect(n),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return{label:n.textContent.trim(),hit:hit===n||n.contains(hit)}});
      const outside=[...page.querySelectorAll('.memory-vector-settings,.ui-field,.memory-vector-actions,.memory-vector-advanced')].filter(n=>rect(n).left<box.left||rect(n).right>box.right).map(n=>n.className);
      const fields=[...form.querySelectorAll('.ui-field')].map(rect),overlap=fields.some((r,i)=>i>0&&r.top<fields[i-1].bottom);
      const key=form.querySelector('input[type=password]');
      return {viewport:[innerWidth,innerHeight],bodyText:document.body.innerText,passwordType:key.type,keyEmpty:!key.value,requests:window.vectorFixture.calls,overflow:document.documentElement.scrollWidth>innerWidth||page.scrollWidth>page.clientWidth,outside,overlap,buttons,disabledButtons,storage:JSON.stringify({...localStorage,...sessionStorage})};
    })()`));
    assert.equal(report.passwordType, 'password'); assert.equal(report.overflow, false); assert.deepEqual(report.outside, []); assert.equal(report.overlap, false);
    if (sample === 'testing') { assert.equal(report.buttons.length, 0); assert.ok(report.disabledButtons > 0); assert.ok(report.bodyText.includes('正在测试向量和重排')); }
    else assert.ok(report.buttons.length);
    assert.ok(report.buttons.every(button => button.hit));
    for (const fragment of [inventedKey, inventedKey.slice(12, 29)]) assert.equal(JSON.stringify(report).includes(fragment), false, 'No credential in text, console or storage');
    assert.deepEqual(report.console.filter(item => item.level === 'error' || item.level === 3), []);
    const png = (await win.webContents.capturePage()).toPNG(); assert.equal(png.includes(Buffer.from(inventedKey)), false);
    fs.writeFileSync(path.join(output, `${width}-${sample}.png`), png);
  } catch (error) { report.error = error.stack; }
  finally { fs.writeFileSync(path.join(output, `${width}-${sample}.json`), JSON.stringify(report, null, 2)); win?.destroy(); app.exit(report.error ? 1 : 0); }
};
