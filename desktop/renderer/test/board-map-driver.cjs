const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = async function ({ scene, output, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { paths, samples: [], console: [], storage: [] }, delay = ms => new Promise(r => setTimeout(r, ms));
  app.on('window-all-closed', () => {}); await app.whenReady();
  const partitions = path.join(userData, 'Partitions'); fs.mkdirSync(partitions); let win;
  try {
    for (const [context, label] of [['map', '地图'], ['building', '施工中'], ['discussing', '讨论中'], ['done', '完成'], ['other', '其他'], ['narrow', '地图']]) {
      const width = 1280, height = 1000;
      const storage = path.join(partitions, 'storage-' + context); fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0);
      report.storage.push({ context, path: storage }); const browserSession = session.fromPartition('persist:' + path.basename(storage));
      assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, width, height, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, height);
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => { for (let i = 0; i < 180; i++) { if (await js(condition)) return; await delay(25); } throw Error(context + ' not ready: ' + condition); };
      const textClick = async (selector, value) => {
        const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent.includes(${JSON.stringify(value)}))`;
        await wait(`!!${find}`); await js(`${find}.click()`); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      };
      await win.loadFile(path.join(scene, 'index.html'), { query: { case: context } });
      await wait('document.querySelectorAll(".map-views button").length === 5');
      assert.equal(await js('boardMapFixture.initialStorage'), 0);
      const initial = await js('({heads:document.querySelectorAll(".map-item-head").length,checks:document.querySelectorAll(".map-check").length,calls:boardMapFixture.calls.slice(),selected:document.querySelector(".map-views [aria-pressed=true]").textContent})');
      if (label === '地图') {
        for (const name of ['十二、项目', '看板里的项目页', '功能地图逐行展开', '圆形标记对齐上一层标题']) await textClick('.map-item-head', name);
        await wait('document.querySelectorAll(".line-row-plan").length === 3');
      } else {
        await textClick('.map-views button', label);
        await wait('!!document.querySelector(".line-row-name")');
      }
      await js('document.fonts.ready');
      const item = await js(`(()=>{
        const rect=n=>n.getBoundingClientRect().toJSON();
        const first=n=>{const r=document.createRange();r.setStart(n.firstChild,0);r.setEnd(n.firstChild,1);return r.getBoundingClientRect().left;};
        const pairs=[...document.querySelectorAll('.map-check')].map(check=>{const head=check.parentElement,parent=head.parentElement.parentElement.closest('.map-node'),title=parent.querySelector(':scope > .map-item-head strong'),s=getComputedStyle(check);return {child:head.querySelector('strong').textContent,left:rect(check).left,parent:first(title),width:rect(check).width,height:rect(check).height,radius:s.borderRadius,background:s.backgroundColor,done:check.classList.contains('done')};});
        const probe=document.createElement('i');document.querySelector('.map-layout').append(probe);probe.style.background='var(--accent-tint)';const purple=getComputedStyle(probe).backgroundColor;probe.remove();
        return {pane:rect(document.querySelector('.conversation-pane')),buttonHeights:[...document.querySelectorAll('.map-views button')].map(n=>rect(n).height),viewport:{width:innerWidth,height:innerHeight},labels:[...document.querySelectorAll('.map-views button')].map(n=>n.textContent),selected:document.querySelector('.map-views [aria-pressed=true]').textContent,pairs,purple,rootChecks:[...document.querySelectorAll('.map-panel > .map-node > .map-item-head .map-check')].length,rows:[...document.querySelectorAll('.line-row-name strong')].map(n=>n.textContent),heads:[...document.querySelectorAll('.map-item-head')].map(n=>({box:rect(n),title:rect(n.querySelector('strong')),count:rect(n.querySelector('small'))})),navigation:rect(document.querySelector('.map-views')),overflow:document.documentElement.scrollWidth>innerWidth+1,text:document.body.innerText,calls:boardMapFixture.calls.slice()};
      })()`);
      report.samples.push({ context, initial, ...item });
      if (screenshots) fs.writeFileSync(path.join(output, context + '.png'), (await win.webContents.capturePage()).toPNG());
      win.destroy(); win = null;
    }
  } catch (error) { report.error = error.stack; console.error(error.stack); }
  finally { if (win) win.destroy(); fs.writeFileSync(path.join(output, 'computed.json'), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
