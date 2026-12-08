const { app, BrowserWindow } = require('electron');
const { writeFileSync } = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

async function historyActions(evalPage, wait) {
  const buttons = '[...document.querySelectorAll(".mobile-history button")]';
  const button = label => `${buttons}.find(node=>node.textContent.trim().startsWith(${JSON.stringify(label)}))`;
  const click = label => evalPage(`${button(label)}.click()`);
  await wait(`!!${button('Other title')}`);
  assert.deepEqual(await evalPage('pagesFixture.calls'), [null, 'more']);
  assert.equal(await evalPage(`${button('first')}.getAttribute('aria-current')`), 'true');
  assert.equal(await evalPage(`${button('no-local')}.disabled && ${button('wrong-runner')}.disabled`), true);
  await click('换窗'); await wait(`!!${button('确定换窗')}`);
  assert.match(await evalPage('document.body.innerText'), /留下交接再换新会话？/);
  await click('取消');
  assert.deepEqual(await evalPage('pagesFixture.changes || []'), []);
  await click('换窗'); await wait(`!!${button('确定换窗')}`);
  await click('确定换窗'); await wait(`${button('Other title')}.disabled`);
  assert.deepEqual(await evalPage('pagesFixture.changes'), [['sample', 'new-session']]);
  await evalPage('pagesFixture.finishChange(true)'); await wait('pagesFixture.completed === 1');
  await evalPage(`${button('Other title')}.click(); ${button('Other title')}.click()`);
  assert.deepEqual(await evalPage('pagesFixture.changes'), [['sample', 'new-session'], ['sample', 'other']]);
  await evalPage('pagesFixture.finishChange(true)'); await wait('pagesFixture.completed === 2');
  for (const room of [{ state: 'busy' }, { state: 'starting' }, { state: 'waiting_approval' }, { wash: { phase: 'start' } }, { sessionPending: true }]) {
    await evalPage(`pagesFixture.setRoom({})`); await wait(`!${button('Other title')}.disabled`);
    await evalPage(`pagesFixture.setRoom(${JSON.stringify(room)})`);
    await wait(`${buttons}.every(node=>node.disabled)`);
  }
  await evalPage('pagesFixture.empty()');
  await wait(`document.body.innerText.includes('暂无历史会话。')`);
}

module.exports = async ({ dir, output, baseline, kinds }) => {
  app.setPath('userData', path.join(dir, 'user-data'));
  app.setPath('appData', dir);
  app.on('window-all-closed', () => {});
  await app.whenReady();
  const report = {};
  let win;
  try {
    for (const kind of kinds) {
      const warnings = [];
      win = new BrowserWindow({ show: false, useContentSize: true, width: ['mobile', 'actions'].includes(kind) ? 390 : 800, height: 720,
        webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, partition: kind } });
      win.webContents.on('console-message', event => { if (['warning', 'error'].includes(event.level)) warnings.push(event.message); });
      win.webContents.beginFrameSubscription(true, () => {});
      const evalPage = source => win.webContents.executeJavaScript(source);
      const wait = async condition => {
        for (let count = 0; count < 200; count++) {
          if (await evalPage(condition)) return;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw Error(`Not ready (${kind}): ${condition}\n${await evalPage('document.body.innerText.slice(0, 700)')}\n${warnings.join('\n')}`);
      };
      await win.loadFile(path.join(dir, 'index.html'), { query: { kind, ...(baseline ? { baseline: '1' } : {}) } });
      if (kind === 'actions') {
        await historyActions(evalPage, wait);
      } else if (kind === 'usage') {
        await wait(`!!document.querySelector('.usage-end')`);
        await evalPage(`document.querySelector('.usage-end').scrollIntoView()`);
        await wait(`document.querySelector('.usage-end').textContent === '到头了'`);
        assert.equal(await evalPage('pagesFixture.usageRequested'), true);
      } else {
        if (kind === 'mobile' && !baseline) {
          const current = '.mnav-current';
          const status = `document.querySelector('${current} [aria-label="查看小机状态"]')`;
          const history = `document.querySelector('${current} button[aria-label="会话记录"]:not(:disabled)')`;
          await wait(`!!document.querySelector('[data-window="sample"]')`);
          await evalPage(`document.querySelector('[data-window="sample"]').click()`);
          await wait(`!!${status} && !document.querySelector('.mnav-under')`);
          await evalPage(`${status}.click()`);
          await wait(`!!${history} && !document.querySelector('.mnav-under')`);
          await evalPage(`pagesFixture.holdLegacy = true; ${history}.click()`);
          await wait(`typeof pagesFixture.finishLegacy === 'function'`);
        }
        const selector = kind === 'desktop' ? '.session-history-row' : `${baseline ? '' : '.mnav-current '}.mobile-session-list > button`;
        const rows = `document.querySelectorAll(${JSON.stringify(selector)})`;
        if (baseline) await wait(`${rows}.length === 120`);
        else {
          await wait(`${rows}.length === 50`);
          assert.deepEqual(await evalPage('pagesFixture.calls'), [{ q: '', cursor: null }]);
          await evalPage(`${rows}[49].parentElement.lastElementChild.scrollIntoView()`);
          if (kind === 'desktop') {
            await wait(`document.querySelector('.session-history-list [role=alert] button')?.textContent === '再读一次'`);
            assert.equal(await evalPage(`${rows}.length`), 50);
            await evalPage(`document.querySelector('.session-history-list [role=alert] button').click()`);
          }
          await wait(`${rows}.length === 100`);
          if (kind === 'mobile') {
            await evalPage('pagesFixture.finishLegacy(); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
            assert.equal(await evalPage(`${rows}.length`), 100);
            assert.equal(await evalPage(`${rows}[0].textContent.includes('记录 1')`), true);
            assert.deepEqual(await evalPage('pagesFixture.calls'), [{ q: '', cursor: null }, { q: '', cursor: '50' }]);
          }
        }
        assert.equal(await evalPage(`${rows}[50].textContent.includes('记录 51')`), true);
        assert.equal(await evalPage(`${rows}[53].hasAttribute('aria-current')`), true);
        await evalPage(`${rows}[51].scrollIntoView()`);
      }
      if (output && kind !== 'actions') {
        await evalPage('document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(done)))');
        writeFileSync(path.join(output, `${kind}.png`), (await win.webContents.capturePage()).toPNG());
      }
      if (kind === 'desktop' && !baseline) {
        const enter = q => evalPage(`(()=>{const field=document.querySelector('input[type=search]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,${JSON.stringify(q)});field.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.session-history-dialog form').requestSubmit();})()`);
        await enter('稀疏');
        await wait(`document.querySelector('.session-history-title')?.textContent === '记录 81'`);
        await enter('旧词');
        await wait(`typeof pagesFixture.finishOld === 'function'`);
        await enter('新词');
        await wait(`document.querySelector('.session-history-title')?.textContent === '记录 120'`);
        await evalPage('pagesFixture.finishOld()');
        assert.equal(await evalPage('pagesFixture.oldSignal.aborted'), true);
        assert.equal(await evalPage(`document.querySelector('.session-history-title').textContent`), '记录 120');
        assert.deepEqual(await evalPage('pagesFixture.calls.slice(-5)'), [
          { q: '稀疏', cursor: null }, { q: '稀疏', cursor: 'continue' }, { q: '旧词', cursor: null },
          { q: '旧词', cursor: 'continue' }, { q: '新词', cursor: null },
        ]);
      }
      assert.deepEqual(warnings, []);
      report[kind] = await evalPage('pagesFixture.calls');
      win.webContents.endFrameSubscription(); win.destroy(); win = null;
    }
    console.log('session pages: ' + JSON.stringify(report));
  } catch (error) {
    console.error(error);
    app.exit(1);
    return;
  } finally { win?.destroy(); }
  app.exit(0);
};
