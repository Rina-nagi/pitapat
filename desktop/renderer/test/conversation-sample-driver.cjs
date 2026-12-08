const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ scene, pageRoot, sceneName, output, label, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData);
  app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.deepEqual(paths, { home, userData });
  if (sceneName) {
    const sessionData = path.join(scene, 'session-data'); fs.mkdirSync(sessionData); app.setPath('sessionData', sessionData);
    paths.sessionData = app.getPath('sessionData'); assert.equal(paths.sessionData, sessionData);
    console.log(JSON.stringify({ sceneName, paths }));
  }
  const report = { label, paths, samples: [], errors: [] }, delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  app.on('window-all-closed', () => {});
  await app.whenReady();
  let win;
  try {
    for (const name of sceneName ? [sceneName] : ['desktop-default', 'desktop-tool', 'mobile-default', 'mobile-side']) {
      const mobile = name.startsWith('mobile'), side = name === 'mobile-side', width = mobile ? 390 : 1100, height = mobile ? 844 : 1120;
      win = new BrowserWindow({ show: false, width, height, webPreferences: { partition: 'conversation-' + name, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      win.setContentSize(width, height);
      if (screenshots) win.webContents.beginFrameSubscription(() => {});
      const js = source => win.webContents.executeJavaScript(source, true);
      win.webContents.on('console-message', event => { if (event.level === 'error' || event.level === 3) report.errors.push({ name, message: event.message }); });
      const wait = async selector => {
        for (let i = 0; i < 150; i++) { if (await js(`!!document.querySelector(${JSON.stringify(selector)})`)) return; await delay(20); }
        throw Error('Missing ' + selector);
      };
      const click = async selector => { await wait(selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(120); };
      await win.loadFile(path.join(pageRoot, mobile ? 'mobile' : 'desktop', 'index.html'), { hash: side ? 'side' : sceneName || '' });
      assert.equal(await js('window.conversationInitialStorage'), 0);
      if (name === 'mobile-hold-quota') {
        report.listHold = await js(`[...document.querySelectorAll('.mobile-window .human-review-hold-label')].map(node=>({text:node.textContent,visible:node.checkVisibility(),fits:node.scrollWidth<=node.clientWidth&&node.scrollHeight<=node.clientHeight}))`);
        assert.equal(report.listHold.length, 1);
        assert.deepEqual(report.listHold[0], { text: '额度用完 · 11/12 04:51重置', visible: true, fits: true });
      }
      if (name.includes('-failure-') && mobile) {
        await js('document.fonts.ready'); await delay(120);
        const list = await js(`(()=>{const row=document.querySelector('.mobile-window');return{text:row.textContent,red:!!row.querySelector('.status-dot.failed'),box:row.getBoundingClientRect().toJSON()}})()`);
        assert.equal(list.text.split('模型报错').length, 2); assert.doesNotMatch(list.text, /400: 模型不存在/); assert.equal(list.red, true);
        if (screenshots) fs.writeFileSync(path.join(output, `${label}-${name}-list.png`), (await win.webContents.capturePage()).toPNG());
      }
      await click(mobile ? '.mobile-window' : '[data-window=sample] .window-select');
      if (!mobile) await click('.inspector-toggle');
      await wait('.turn-process-summary');
      if (!await js('document.querySelector(".turn-process-group>details").open')) await click('.turn-process-summary');
      await wait('.trace-block');
      if (name.startsWith('desktop-quota') && await js('!!document.querySelector(".usage-toggle")')) await click('.usage-toggle');
      if (name === 'desktop-quota-confirm' || name === 'desktop-quota-result') {
        await click('.usage-credit-row>.ui-button');
        assert.equal(await js('quotaCalls.length'), 0);
        assert.equal(await js('document.activeElement.textContent'), '取消');
        if (name === 'desktop-quota-result') await click('.ui-confirm-dialog button[data-variant="danger"]');
      }
      if (name === 'desktop-tool' && !await js('document.querySelector(".trace-block").open')) {
        await js('Promise.all([...document.querySelectorAll(".turn-process-item")].flatMap(node=>node.getAnimations()).map(animation=>animation.finished.catch(()=>{})))');
        await click('.trace-block summary');
        assert.equal(await js('document.querySelector(".trace-output").checkVisibility()'), true);
      }
      await js('document.fonts.ready'); await delay(120);
      if (mobile) {
        await js('Promise.all(document.querySelector(".mnav-current").getAnimations().map(animation=>animation.finished.catch(()=>{})))'); await delay(20);
        assert.equal(await js('!!document.querySelector(".mnav-under")'), false);
      }
      const measured = await js(`(()=>{
        const box=n=>n?.getBoundingClientRect().toJSON(), shown=n=>!!n&&n.checkVisibility();
        const header=document.querySelector(${JSON.stringify(mobile ? '.mnav-current .mobile-header' : '.conversation-header')}), surface=document.querySelector('.conversation-surface'), details=document.querySelector('.usage-details'), usage=document.querySelector('.conversation-usage-summary'), heading=document.querySelector('.mobile-heading'), strong=heading?.querySelector('strong'), status=heading?.querySelector('.mobile-status-link');
        return{storageKeys:Object.keys(localStorage),viewport:{width:innerWidth,height:innerHeight},header:box(header),caption:document.querySelector('.private-caption')?.textContent,buttons:[...header.querySelectorAll('button')].map(n=>({label:n.getAttribute('aria-label'),box:box(n)})),surface:surface?{border:getComputedStyle(surface).borderTopWidth,radius:getComputedStyle(surface).borderTopLeftRadius,shadow:getComputedStyle(surface).boxShadow}:null,inspector:!!document.querySelector('.inspector-open'),scope:!!document.querySelector('.history-scope'),toolOpen:document.querySelector('.trace-block').open,toolCount:document.querySelectorAll('.trace-block').length,toolBorder:getComputedStyle(document.querySelector('.trace-block')).borderTopWidth,composerBorder:getComputedStyle(document.querySelector('.composer,.mobile-input-frame,.mobile-input-seat')).borderTopWidth,usage:usage?{text:usage.textContent,box:box(usage),border:getComputedStyle(usage).borderTopWidth,padding:getComputedStyle(usage).paddingTop,fontSize:getComputedStyle(usage).fontSize}:null,details:details?{visible:shown(details),text:details.textContent,box:box(details)}:null,footer:document.querySelector('.conversation-footer')?.textContent,identity:heading?.querySelector('[role=group]')?.getAttribute('aria-label'),thread:heading?.querySelector('.mobile-conversation-thread')?.textContent,nameFont:strong?getComputedStyle(strong).fontSize:null,statusFont:status?getComputedStyle(status).fontSize:null,nameBox:box(strong),status:box(status),sameParent:!!strong&&strong.closest('.mobile-private-name')===status?.parentElement,statusDot:!!status?.querySelector('.status-dot'),overflow:document.documentElement.scrollWidth>innerWidth};
      })()`);
      report.samples.push({ name, ...measured });
      assert.deepEqual(measured.viewport, { width, height });
      if (label === 'after') {
        assert.equal(measured.overflow, false);
        assert.equal(measured.toolCount, 1);
        assert.equal(await js('document.querySelectorAll(".activity-indicator").length'), 0);
        assert.equal(await js('!!document.querySelector(".turn-process-summary .trace-title")'), true);
        assert.equal(measured.toolOpen, name === 'desktop-tool');

        assert.ok(parseFloat(measured.composerBorder) > 0);
        if (mobile) {

          assert.ok(parseFloat(measured.nameFont) >= 16 && parseFloat(measured.statusFont) >= 12);
          if (side) { assert.equal(measured.identity, '很长的样张鼠名字 · 非常长的工作线名称'); assert.equal(measured.thread, '非常长的工作线名称用于检查省略'); }
          assert.equal(measured.sameParent, true); assert.equal(measured.statusDot, true);
          assert.ok(measured.nameBox.right <= measured.status.left && Math.abs((measured.nameBox.top + measured.nameBox.bottom) / 2 - (measured.status.top + measured.status.bottom) / 2) < 1);
          assert.ok(measured.buttons.every(button => button.box.width >= 44 && button.box.height >= 44), JSON.stringify({ name, buttons: measured.buttons }));
        } else {
          assert.equal(measured.inspector, true);

          assert.equal(measured.scope, false); assert.doesNotMatch(measured.caption, /工作中|这台电脑|样张工作区/);
            assert.ok(measured.usage.box.height <= 24 && parseFloat(measured.usage.fontSize) >= 12);
          assert.match(measured.usage.text, /12\.3|12,345/); assert.match(measured.usage.text, /Session: 64 KB/);
          assert.equal(measured.details.visible, name.startsWith('desktop-quota'));
          assert.match(measured.details.text, name === 'desktop-quota-result' ? /\b0%/ : /17%/); assert.match(measured.details.text, /3 次/);
          if (measured.details.visible) assert.ok(measured.details.box.bottom <= measured.usage.box.top && measured.details.box.left >= 0 && measured.details.box.right <= width);
          const menu = measured.buttons.find(button => button.label === '会话菜单').box, settings = measured.buttons.find(button => button.label === '窗口设置').box;
          assert.deepEqual([menu.width, menu.height], [settings.width, settings.height]);
        }
      }
      if (name.includes('-hold-')) {
        const holds = await js(`(()=>{const selector=${JSON.stringify(mobile ? '.mnav-current .human-review-hold-label' : '.window-select>.human-review-hold-label,.private-caption .human-review-hold-label')};return[...document.querySelectorAll(selector)].map(node=>({text:node.textContent,visible:node.checkVisibility(),fits:node.scrollWidth<=node.clientWidth&&node.scrollHeight<=node.clientHeight,box:node.getBoundingClientRect().toJSON(),font:getComputedStyle(node).fontSize,lineHeight:getComputedStyle(node).lineHeight}))})()`);
        report.samples.at(-1).holds = holds;
        assert.equal(measured.overflow, false);
        assert.equal(holds.length, name.endsWith('-none') ? 0 : mobile ? 1 : 2);
        for (const hold of holds) {
          assert.equal(hold.text, name.endsWith('-cybersecurity') ? '被判停着 · 等你处理' : '额度用完 · 11/12 04:51重置');
          assert.equal(hold.visible, true); assert.equal(hold.fits, true);
          assert.ok(hold.box.left >= 0 && hold.box.right <= width && hold.box.top >= 0 && hold.box.bottom <= height);
        }
      }
      if (name.includes('-failure-')) {
        const issues = await js(`(()=>{const roots=[...document.querySelectorAll(${JSON.stringify(mobile ? '.mnav-current .mobile-header' : '.window-row[data-window=sample],.private-caption')})];return roots.map(root=>({kind:root.matches('.window-row')?'row':'header',text:root.textContent,labels:[...root.querySelectorAll('.human-review-hold-label')].map(node=>({text:node.textContent,visible:node.checkVisibility(),fits:node.scrollWidth<=node.clientWidth&&node.scrollHeight<=node.clientHeight,box:node.getBoundingClientRect().toJSON()})),red:!!root.querySelector('.status-dot.failed'),box:root.getBoundingClientRect().toJSON()}))})()`);
        report.samples.at(-1).issues = issues;
        assert.equal(issues.length, mobile ? 1 : 2); assert.equal(measured.overflow, false);
        for (const issue of issues) {
          assert.equal(issue.red, true);
          assert.deepEqual(issue.labels.map(item => item.text), [...(name.endsWith('-held') ? ['被判停着 · 等你处理'] : []), ...(mobile ? [] : ['模型报错'])]);
          if (mobile) assert.equal(issue.text.split('模型报错').length, 2);
          assert.doesNotMatch(issue.text, /400: 模型不存在/);
          for (const item of issue.labels) { assert.equal(item.visible, true); assert.equal(item.fits, true); assert.ok(item.box.left >= 0 && item.box.right <= width); }
        }
        if (screenshots && !mobile) for (const issue of issues) {
          const { x, y, width: w, height: h } = issue.box;
          fs.writeFileSync(path.join(output, `${label}-${name}-${issue.kind}.png`), (await win.webContents.capturePage({ x: Math.floor(x), y: Math.floor(y), width: Math.ceil(w), height: Math.ceil(h) })).toPNG());
        }
      }
      if (sceneName && !name.includes('-hold-') && !name.includes('-failure-')) {
        const credit = await js(`(()=>{const row=document.querySelector('.usage-credit-row'),button=row?.querySelector('button'),box=n=>n?.getBoundingClientRect().toJSON();return{sidebar:!document.querySelector('.desktop').classList.contains('sidebar-hidden'),inspector:document.querySelector('.desktop').classList.contains('inspector-open'),row:box(row),button:box(button),rows:[...document.querySelectorAll('.usage-account,.usage-window-name,.usage-row,.usage-own dt')].map(n=>({text:n.textContent,box:box(n)})),dialog:document.querySelector('dialog')?.open,calls:window.quotaCalls}})()`);
        report.samples.at(-1).credit = credit;
        assert.equal(credit.sidebar, !credit.inspector || width >= 268 + 360 + 560, 'the left column folds only when the order panel leaves the centre under 560');
        assert.match(measured.details.text, /5 小时.*7 天.*速度37.4 tok\/s（最近 20 步）/);
        for (let i = 1; i < credit.rows.length; i++) assert.ok(credit.rows[i].box.top >= credit.rows[i-1].box.bottom - 1);
        if (name === 'desktop-quota-claude') assert.equal(credit.row, undefined);
        else {
          assert.ok(credit.button.width > 0 && credit.button.right <= measured.details.box.right);
          assert.ok(credit.button.left >= credit.row.left);
          assert.match(measured.details.text, name === 'desktop-quota-result' ? /1 张.*12-02 06:59 到期.*重置了/ : /2 张.*12-01 04:32 到期、12-02 06:59 到期/);
        }
        assert.equal(Boolean(credit.dialog), name === 'desktop-quota-confirm');
        if (name === 'desktop-quota-confirm') assert.match(await js('document.querySelector("dialog").textContent'), /12-01 04:32 到期.*马上重置 Codex 额度.*用掉就回不来/);
        if (name === 'desktop-quota-result') {
          assert.equal(credit.calls.length, 1); assert.equal(credit.calls[0].creditId, 'sample-first');
        } else assert.equal(credit.calls.length, 0);
      }
      if (screenshots) { win.webContents.invalidate(); await delay(100); fs.writeFileSync(path.join(output, `${label}-${name}.png`), (await win.webContents.capturePage()).toPNG()); }
      if (label === 'after' && name === 'desktop-tool') {
        await js('conversationFixture.update()'); await delay(100);
        assert.equal(await js('document.querySelector(".trace-block").open'), true);
        await js('conversationFixture.update("done")'); await delay(100);
        assert.equal(await js('document.querySelector(".trace-block").open'), true);
      }
      if (label === 'after' && name.startsWith('desktop-quota')) {
        if (name === 'desktop-quota-confirm') {
          await click('.ui-confirm-dialog button[data-variant="secondary"]'); assert.equal(await js('quotaCalls.length'), 0);
        }
        if (name === 'desktop-quota-result') {
          await click('.usage-credit-row>.ui-button'); await click('.ui-confirm-dialog button[data-variant="danger"]');
          assert.match(await js('document.querySelector(".usage-credit-row").textContent'), /0 张.*重置了/);
        }
        await click('.usage-toggle'); assert.equal(await js('document.querySelector(".usage-details").checkVisibility()'), false);
        await click('.usage-toggle');
        if (name === 'desktop-quota-result') assert.equal(await js('document.querySelector(".usage-credit-row")'), null);
      }
      console.log(name + ' measured');
      if (screenshots) win.webContents.endFrameSubscription();
      win.destroy(); win = null;
    }
    assert.deepEqual(report.errors, []);
  } catch (error) { report.error = error.stack; console.error(error); }
  finally {
    fs.writeFileSync(path.join(output, `${label}${sceneName ? '-' + sceneName : ''}-computed.json`), JSON.stringify(report, null, 2));
    if (win) win.destroy(); app.exit(report.error ? 1 : 0);
  }
};
