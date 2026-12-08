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
    for (const context of ['desktop-dashboard', 'desktop-projects', 'desktop-active', 'desktop-thread', 'desktop-watches', 'desktop-map', 'desktop-pending', 'desktop-queued', 'mobile-threads', 'mobile-pending']) {
      const [platform, kind] = context.split('-'), mobile = platform === 'mobile', width = mobile ? 390 : 1280, height = mobile ? 844 : 1000;
      const storage = path.join(partitions, 'storage-' + context); fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0);
      report.storage.push({ context, path: storage }); const browserSession = session.fromPartition('persist:' + path.basename(storage));
      assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, width, height, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, height);
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => { for (let i = 0; i < 180; i++) { if (await js(condition)) return; await delay(25); } throw Error(context + ' not ready: ' + condition + '\n' + await js('document.body.innerText')); };
      const click = async selector => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(50); await wait('!document.querySelector(".mnav-under")'); };
      const textClick = async (selector, text) => { const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent.includes(${JSON.stringify(text)}))`; await wait(`!!${find}`); await js(`${find}.click()`); await delay(50); await wait('!document.querySelector(".mnav-under")'); };
      await win.loadFile(path.join(scene, platform, 'index.html'), { query: { case: context } });
      assert.equal(await js('boardSummaryFixture.initialStorage'), 0);
      if (!mobile) {
        await click('[data-window=primary] .window-select');
        await click('.desktop:not([hidden]) .sidebar-home');
        if (kind !== 'dashboard') {
          await textClick('.desktop:not([hidden]) .dashboard-card h2', '项目与线程');
          await wait('document.querySelectorAll(".metric").length===3');
          if (['active', 'thread'].includes(kind)) await textClick('.metric', '施工中的线');
          if (kind === 'thread') { await textClick('.board-summary-row', '整理项目首页'); await wait('document.querySelectorAll(".thread-actions-row .ui-button").length===2'); }
          if (kind === 'watches') { await textClick('.board-nav button', '盯梢'); await wait('!!document.querySelector(".private-watch-page .ended")'); }
          if (kind === 'map') { await click('.project-card-open'); await wait('!!document.querySelector(".map-layout")'); }
          if (kind === 'pending') { await textClick('.metric', '待拍板'); await wait('!!document.querySelector(".pending-table")'); }
          if (kind === 'queued') { await textClick('.metric', '排队中的窗'); await wait('!!document.querySelector(".board-summary-row")'); }
        }
      } else {
        await click('[aria-label="Dashboard"]');
        await wait('document.querySelectorAll(".mobile-dashboard-links button").length>=5');
        await textClick('.mobile-dashboard-links button', '看板');
        await wait('!!document.querySelector(".mobile-pending-card.replied")');
        if (kind === 'threads') { await textClick('.mobile-board [aria-label="看板栏目"] button', '线 ·'); await wait('document.querySelectorAll(".mobile-thread-card").length===2'); }
        await wait('!document.querySelector(".mnav-under")');
      }
      await js('document.fonts.ready'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      const item = await js(`(()=>{
        const root=${JSON.stringify(mobile ? '.mnav-current ' : '.desktop:not([hidden]) ')};
        const style=n=>{const s=getComputedStyle(n);let p=n,bg;const chain=[];while(p){const c=getComputedStyle(p);chain.push({tag:p.tagName,classes:p.className,background:c.backgroundColor,image:c.backgroundImage});if(!bg&&c.backgroundColor!=='rgba(0, 0, 0, 0)')bg=c.backgroundColor;p=p.parentElement;}return{background:s.backgroundColor,effective:bg,chain};};
        const selectors=['.board-page','.project-card','.board-summary-row','.thread-grid .box','.discussion-head','.private-watch-page','.private-watch-page .ended','.map-layout','.map-panel','.dashboard-home','.dashboard-card','.pending-table','.ask-replied-note p','.mobile-board','.mobile-thread-card','.mobile-pending-card.replied'];
        const surfaces=Object.fromEntries(selectors.map(selector=>{const n=document.querySelector(root+selector);return[selector,n&&style(n)];}).filter(([,n])=>n));
        const buttons=[...document.querySelectorAll('.thread-actions-row .ui-button')].map(n=>{const s=getComputedStyle(n);const probe=document.createElement('i');n.parentElement.append(probe);probe.style.backgroundColor='var(--surface-button)';probe.style.fontSize='var(--font-control)';const c=getComputedStyle(probe),result={text:n.textContent,fontSize:s.fontSize,height:n.getBoundingClientRect().height,background:s.backgroundColor,expectedBackground:c.backgroundColor,minimumFont:c.fontSize,variant:n.dataset.variant,size:n.dataset.size};probe.remove();return result;});
        const metric=[...document.querySelectorAll('.metric')].map(n=>({tag:n.tagName,text:n.textContent}));
        return{viewport:{width:innerWidth,height:innerHeight},surfaces,buttons,metric,text:document.querySelector(root.trim())?.innerText,calls:boardSummaryFixture.calls};
      })()`);
      report.samples.push({ context, ...item });
      if (screenshots) fs.writeFileSync(path.join(output, context + '.png'), (await win.webContents.capturePage()).toPNG());
      win.destroy(); win = null;
    }
  } catch (error) { report.error = error.stack; console.error(error.stack); }
  finally { if (win) win.destroy(); fs.writeFileSync(path.join(output, 'computed.json'), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
