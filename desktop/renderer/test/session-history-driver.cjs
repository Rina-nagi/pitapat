const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = async ({ scene, output, screenshots }) => {
  const home = path.join(scene, 'home'), userData = path.join(scene, 'user-data'), appData = path.join(home, 'app-data');
  fs.mkdirSync(userData); fs.mkdirSync(appData);
  app.setPath('home', home); app.setPath('appData', appData); app.setPath('userData', userData);
  const report = { paths: { home: app.getPath('home'), userData: app.getPath('userData') }, scenes: [], console: [], checks: [] };
  assert.equal(report.paths.home, home); assert.equal(report.paths.userData, userData);
  app.on('window-all-closed', () => {}); await app.whenReady();
  let win;
  try {
    for (const kind of ['narrow', 'multiple']) {
      const storage = path.join(userData, 'Partitions', kind);
      fs.mkdirSync(storage, { recursive: true }); assert.deepEqual(fs.readdirSync(storage), []);
      const browserSession = session.fromPartition('persist:' + kind);
      assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, webPreferences: { session: browserSession, sandbox: true, contextIsolation: true, backgroundThrottling: false } });
      win.setContentSize(1100, 900);
      win.webContents.on('console-message', event => report.console.push({ kind, level: event.level, message: event.message }));
      win.webContents.beginFrameSubscription(true, () => {});
      const js = code => win.webContents.executeJavaScript(code, true), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      const wait = async condition => { for (let i = 0; i < 200; i++) { if (await js(condition)) return; await delay(20); } throw Error('Not ready: ' + condition); };
      const click = async selector => { await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(20); };
      const fill = value => js(`(()=>{const n=document.querySelector('[aria-label="搜索会话记录"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      const search = async value => { await fill(value); await js(`document.querySelector('.session-history-dialog form').requestSubmit()`); };
      const ready = () => wait(`document.querySelector('.session-history-list')?.getAttribute('aria-busy')==='false'`);
      const view = async id => { await click(`[data-history-id="${id}"] button:first-child`); await wait(`!!document.querySelector('.session-handoff-dialog[open]') && !document.querySelector('.session-handoff-dialog [role=status]')`); };
      await win.loadFile(path.join(scene, 'index.html'));
      await wait('!!document.querySelector(".window-select")'); await click('.window-select');
      await wait('!!document.querySelector(".inspector-toggle")'); await click('.inspector-toggle');
      await click('[aria-label="会话菜单"]'); await click('.menu-anchor .popup button:last-child'); await ready();
      assert.deepEqual(await js('window.initialHistoryStorage'), { local: 0, session: 0 });
      assert.equal(await js('innerWidth'), 1100);
      assert.equal(await js('!!document.querySelector(".inspector-open.sidebar-hidden")'), true, 'at 1100 the order panel folds the left column to keep a 560 centre');
      assert.equal(await js('document.activeElement.getAttribute("aria-label")'), '搜索会话记录');
      await js(`document.querySelectorAll('.session-history-row').forEach((n,i)=>n.dataset.historyId=historyFixture.rows[i].localSessionId||'old')`);
      if (kind === 'multiple') { await search('会话记录弹窗'); await ready(); }
      await js('document.fonts.ready'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      const measured = await js(`(()=>{const dialog=document.querySelector('.session-history-dialog'),r=dialog.getBoundingClientRect();return {kind:${JSON.stringify(kind)},rows:[...dialog.querySelectorAll('.session-history-row')].map(n=>{const title=n.querySelector('.session-history-title'),orders=n.querySelector('.session-history-orders'),buttons=[...n.querySelectorAll('button')],copy=n.querySelector('.session-history-copy').getBoundingClientRect();return {title:title.textContent,orders:orders?.textContent,meta:n.querySelector('.session-history-meta').textContent,titleOverflow:getComputedStyle(title).textOverflow,titleWrap:getComputedStyle(title).whiteSpace,titleTruncated:title.scrollWidth>title.clientWidth,orderOverflow:orders&&getComputedStyle(orders).textOverflow,orderWrap:orders&&getComputedStyle(orders).whiteSpace,orderTruncated:orders&&orders.scrollWidth>orders.clientWidth,within:[n,...buttons].every(x=>{const b=x.getBoundingClientRect();return b.left>=r.left&&b.right<=r.right}),separate:copy.right<=buttons[0].getBoundingClientRect().left,actions:buttons.map(b=>b.textContent),disabled:buttons.map(b=>b.disabled)}})};})()`);
      assert.equal(measured.rows.length, kind === 'narrow' ? 7 : 1);
      for (const row of measured.rows) { assert.equal(row.within, true); assert.equal(row.separate, true); assert.deepEqual(row.actions, ['查看', '切换']); assert.equal(row.titleOverflow, 'ellipsis'); assert.equal(row.titleWrap, 'nowrap'); }
      if (kind === 'narrow') {
        assert.equal(measured.rows[0].titleTruncated, true); assert.equal(measured.rows[0].orderTruncated, true);
        assert.equal(measured.rows[0].orderOverflow, 'ellipsis'); assert.equal(measured.rows[0].orderWrap, 'nowrap');
        assert.equal(measured.rows[1].orders, 'TASK-101 · TASK-102 · TASK-103');
        assert.equal(measured.rows[2].orders, undefined); assert.match(measured.rows[2].meta, /当前 · pi/);
        assert.equal(measured.rows[3].orders, 'TASK-104'); assert.equal(measured.rows[4].title, 'old-cli');
        assert.equal(measured.rows[4].disabled[1], true); assert.equal(measured.rows[6].disabled[1], true);
      }
      report.scenes.push(measured);
      if (screenshots) fs.writeFileSync(path.join(output, `${kind}.png`), (await win.webContents.capturePage()).toPNG());
      if (kind === 'narrow') {
        await view('written');
        assert.match(await js('document.querySelector(".session-handoff-text").textContent'), /交接独有暗号/);
        assert.equal(await js('document.querySelector(".session-handoff-dialog").querySelectorAll("img").length'), 0);
        await click('[aria-label="关闭会话摘要"]');
        for (const [id, text] of [['open', '还没写摘要'], ['none', '这一段没记下交接'], ['old', '这一段没记下交接'], ['error', '这一段没记下交接']]) {
          await view(id); assert.ok((await js('document.querySelector(".session-handoff-dialog").textContent')).includes(text)); await click('[aria-label="关闭会话摘要"]');
        }
        assert.equal(await js('historyFixture.requests.some(r=>r.route.includes("undefined/handoff"))'), false);
        await click('[data-history-id="multi"] button:first-child'); await wait('typeof historyFixture.resolveView==="function"');
        await click('[aria-label="关闭会话摘要"]'); await view('open');
        await js('historyFixture.resolveView({status:"written",text:"迟到的另一段"})'); await delay(30);
        assert.ok((await js('document.querySelector(".session-handoff-dialog").textContent')).includes('还没写摘要'));
        await click('[aria-label="关闭会话摘要"]');
        report.checks.push('summary written/open/none, legacy/error, safe text, late result isolation');
        const beforeTyping = await js('historyFixture.requests.length');
        await fill('交接独有暗号'); await delay(150);
        assert.equal(await js('historyFixture.requests.length'), beforeTyping);
        await js(`document.querySelector('.session-history-dialog form').requestSubmit()`); await ready();
        assert.equal(await js('document.querySelectorAll(".session-history-row").length'), 1);
        assert.equal(await js('historyFixture.requests.at(-1).route'), '/api/agents/sample/sessions?q=' + encodeURIComponent('交接独有暗号'));
        await fill(''); await ready(); assert.equal(await js('document.querySelectorAll(".session-history-row").length'), 7);
        await search('慢的搜索'); await wait('typeof historyFixture.resolveSearch==="function"');
        await search('会话记录弹窗'); await ready(); await js('historyFixture.resolveSearch()'); await delay(40);
        assert.equal(await js('document.querySelectorAll(".session-history-row").length'), 1);
        assert.equal(await js('document.querySelector(".session-history-title").textContent'), '会话记录弹窗');
        await js('historyFixture.failList=true'); await search('重试'); await ready();
        assert.ok(await js('!!document.querySelector(".session-history-dialog [role=alert]")'));
        await search('重试'); await ready(); assert.equal(await js('!!document.querySelector(".session-history-dialog [role=alert]")'), false);
        await fill(''); await ready();
        await js(`historyFixture.patch(data=>{data.rooms.sample.state='busy'})`); await delay(30);
        assert.equal(await js('[...document.querySelectorAll(".session-history-actions button:last-child")].every(n=>n.disabled)'), true);
        await js(`historyFixture.patch(data=>{data.rooms.sample.state='idle';data.rooms.sample.wash={phase:'start'}})`); await delay(30);
        assert.equal(await js('[...document.querySelectorAll(".session-history-actions button:last-child")].every(n=>n.disabled)'), true);
        await js(`historyFixture.patch(data=>{data.rooms.sample.wash=null})`); await delay(30);
        await js(`historyFixture.holdSwitch=true;const n=document.querySelector('.session-history-actions button:last-child');n.click();n.click()`);
        assert.deepEqual(await js('historyFixture.switches'), [{ id: 'sample', localSessionId: 'written' }]);
        await js('historyFixture.resolveSwitch(false)'); await delay(30);
        assert.ok(await js('!!document.querySelector(".session-history-dialog[open]")'));
        await js('historyFixture.holdSwitch=false'); await click('.session-history-actions button:last-child');
        await wait('!document.querySelector(".session-history-dialog")');
        assert.equal(await js('document.activeElement.getAttribute("aria-label")'), '会话菜单');
        await click('[aria-label="会话菜单"]'); await click('.menu-anchor .popup button:last-child'); await ready();
        await js('historyFixture.holdSwitch=true'); await click('.session-history-actions button:last-child');
        await click('[aria-label="关闭会话记录"]');
        await click('[aria-label="会话菜单"]'); await click('.menu-anchor .popup button:last-child'); await ready();
        await js('historyFixture.resolveSwitch(true)'); await delay(30);
        assert.ok(await js('!!document.querySelector(".session-history-dialog[open]")'), 'late switch cannot close a reopened dialog');
        report.checks.push('submit-only server search, clear, reordered reads, retry, busy/wash/runner/legacy switch guards, single switch, failure stays open, late switch isolation');
      }
      win.webContents.endFrameSubscription(); win.destroy(); win = null;
      await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(row => ['warning', 'error'].includes(row.level)), [], 'renderer Console');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, 'session-history.json'), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
