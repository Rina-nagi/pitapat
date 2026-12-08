const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async ({ scene, output }) => {
  const home = path.join(scene, 'home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  assert.equal(app.getPath('home'), home); assert.equal(app.getPath('userData'), userData); assert.equal(process.env.HOME, home);
  const report = { paths: { home, userData }, samples: [], cases: [], errors: [] };
  app.on('window-all-closed', () => {}); await app.whenReady();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let win;
  try {
    const scenes = ['receipt-history-late', 'receipt-history', 'remote-receipt-history-late', 'remote-receipt-history', 'build-history', 'docs', 'docs-main', 'docs-other', 'docs-pending', 'docs-discard', 'docs-save-failure', 'build', 'build-existing', 'build-recovered', 'build-mismatch', 'build-other-main', 'build-put-failure', 'build-ambiguous', 'build-gone', 'build-conflict', 'build-session-busy', 'build-session-lost', 'build-session-unknown', 'receipt', 'intro', 'tour', 'tour-skip', 'tour-escape', 'remote-tour', 'missing-tour-target', 'resume', 'first', 'first-other', 'first-history', 'guide-gone'];
    for (const sample of scenes) {
      win = new BrowserWindow({ show: false, width: 1280, height: 800, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, partition: `onboarding645-${sample}` } });
      win.webContents.on('console-message', event => { if (event.level === 'error') report.errors.push({ sample, message: event.message }); });
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async expression => { for (let i = 0; i < 200; i++) { if (await js(expression)) return; await delay(30); } throw Error('Timed out: ' + expression + ': ' + await js('document.body.innerText')); };
      const click = async text => { const node = `[...document.querySelectorAll('button')].find(n=>n.checkVisibility()&&n.textContent.trim()===${JSON.stringify(text)})`; await wait(`!!(${node}) && !(${node}).disabled`); await js(`(${node}).click()`); await delay(80); };
      const shot = async name => {
        await js('document.fonts.ready'); await delay(120);
        const geometry = await js('({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth,sidebar:[...document.querySelectorAll(".sidebar")].some(n=>n.checkVisibility())})');
        assert.equal(geometry.width, 1280); assert.equal(geometry.height, 800); assert.equal(geometry.overflow, false); assert.equal(geometry.sidebar, true);
        fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG()); report.samples.push({ name, ...geometry });
      };
      await win.loadFile(path.join(scene, 'app.html'), { query: { scene: sample } });
      await wait('!!window.onboardingSample && !!document.querySelector(".desktop")');
      assert.equal(await js('window.storageBefore'), 0);
      if (sample.startsWith('first')) {
        await click('主窗口');
        if (sample === 'first-history') { assert.equal(await js('!!document.querySelector(".onboarding-guide")'), false); await js('window.onboardingSample.loadHistory()'); await wait('document.body.innerText.includes("已经说过第一句话")'); assert.equal(await js('!!document.querySelector(".onboarding-guide")'), false); }
        else await wait('document.body.innerText.includes("没想法？放入旅行相册草稿")');
        if (sample === 'first-other') { await click('其他窗口'); await wait('document.body.innerText.includes("开始聊聊吧。")'); assert.equal(await js('!!document.querySelector(".onboarding-guide")'), false); }
      }
      else if (!sample.includes('receipt-history')) await wait('!!document.querySelector(".onboarding h1,.onboarding-guide h1,.onboarding-guide h2")');
      if (sample.startsWith('docs-') && !['docs-main', 'docs-other'].includes(sample)) {
        for (const [title, value] of [['SP 第一段', '第一段的新内容'], ['SP 第二段', '第二段的新内容']]) {
          await js(`[...document.querySelector('.workspace-doc-row[aria-label=${JSON.stringify(title)}]').querySelectorAll('button')].find(n=>n.textContent==='现在去写').click()`);
          await wait('!!document.querySelector("#workspace-doc-content") && !document.querySelector("#workspace-doc-content").disabled');
          await js(`(()=>{const n=document.querySelector('#workspace-doc-content');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event('input',{bubbles:true}));})()`);
          await click('保存草稿');
        }
        assert.deepEqual(await js('window.onboardingSample.writes'), []);
        await click('说明书就这样，继续'); await wait('document.body.innerText.includes("有 2 块还没保存")'); await shot(sample);
        await click('回去'); assert.deepEqual(await js('window.onboardingSample.writes'), []);
        await click('说明书就这样，继续');
        if (sample === 'docs-discard') { await click('不保存，继续'); await wait('window.onboardingSample.record().step==="build"'); assert.deepEqual(await js('window.onboardingSample.writes'), []); }
        else {
          await click('保存并继续');
          if (sample === 'docs-save-failure') { await wait('document.body.innerText.includes("第二段写失败")'); assert.equal(await js('window.onboardingSample.record().step'), 'docs'); await shot(sample + '-retained'); await js('window.onboardingSample.clearFailure()'); await click('说明书就这样，继续'); await click('保存并继续'); }
          await wait('window.onboardingSample.record().step==="build"');
          const writes = await js('window.onboardingSample.writes'); assert.deepEqual(writes.map(row => row.key), sample === 'docs-save-failure' ? ['system', 'user', 'user'] : ['system', 'user']);
        }
      } else if (sample.startsWith('build')) {
        await wait('!!document.querySelector(".onboarding-build .onboarding-doc-summary") || document.body.innerText.includes("有两扇主窗")'); await shot(sample);
        if (sample === 'build-ambiguous') { assert.equal(await js('window.onboardingSample.calls.some(row=>row[2]==="POST"||row[2]==="PUT")'), false); }
        else {
          await click(['build', 'build-gone', 'build-conflict'].includes(sample) ? '建立主窗' : '使用这个主窗，继续');
          if (sample === 'build-other-main') { await wait('document.body.innerText.includes("现在主 agent 是")'); await shot(sample + '-confirm'); await click('不换，继续'); }
          if (sample === 'build-put-failure') { await wait('document.body.innerText.includes("样张后台：保存主 agent 失败")'); assert.equal(await js('window.onboardingSample.record().step'), 'build'); await js('window.onboardingSample.clearFailure()'); await click('再试一次'); }
          if (sample.startsWith('build-session')) {
            await wait('!!document.querySelector(".onboarding-build [role=alert]")');
            assert.equal(await js('window.onboardingSample.record().step'), 'build');
            await js('window.onboardingSample.clearFailure()');
            if (sample === 'build-session-unknown') { await click('再试一次'); await wait('document.body.innerText.includes("不重复换会话")'); assert.equal(await js('window.onboardingSample.calls.filter(row=>row[1].endsWith?.("/session/new")).length'), 1); await js('window.onboardingSample.resolveSession()'); }
            await click('再试一次');
          }
          await wait('window.onboardingSample.record().step==="guide"');
          const calls = await js('window.onboardingSample.calls'), starts = calls.filter(row => row[1] === '/api/login' && row[2] === 'POST');
          assert.equal(starts.length, ['build', 'build-gone', 'build-conflict', 'build-mismatch'].includes(sample) ? 1 : 0);
          if (sample === 'build-mismatch') assert.equal(starts[0][3].windowId, 'sample-main');
          assert.equal(calls.filter(row => row[1].endsWith?.('/session/new')).length, sample === 'build-session-busy' ? 2 : sample === 'build-existing' || sample.startsWith('build-session') ? 1 : 0);
          assert.equal(calls.filter(row => row[1] === '/api/main-agent' && row[2] === 'PUT').length, sample === 'build-other-main' ? 0 : sample === 'build-put-failure' ? 2 : 1);
          assert.equal(await js('window.onboardingSample.record().mainWindowId'), 'sample-main');
        }
      } else if (['tour', 'tour-skip', 'tour-escape', 'remote-tour', 'missing-tour-target', 'resume'].includes(sample)) {
        if (sample === 'resume') { await shot('resume'); await click('继续上次引导'); } else await click('带我认一下按钮');
        const first = sample === 'resume' ? 4 : 1;
        const postsBefore = await js('window.onboardingSample.calls.filter(row=>row[2]==="POST").length');
        for (let index = first; index <= 7; index++) {
          if (sample === 'missing-tour-target' && index === 6) continue;
          await wait(`document.querySelector('.driver-popover-progress-text')?.textContent==='认识界面 ${index} / 7'`);
          await wait('[...document.querySelectorAll(".driver-active-element")].filter(n=>n.checkVisibility({opacityProperty:true,visibilityProperty:true})).length===1');
          if (sample === 'tour-skip') { await click('跳过'); break; }
          if (sample === 'tour-escape') { win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'}); win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'}); break; }
          const target = await js(`(()=>{const nodes=[...document.querySelectorAll('.driver-active-element')].filter(n=>n.checkVisibility());const r=document.querySelector('.driver-popover').getBoundingClientRect();return{count:nodes.length,device:nodes[0]?.closest('.desktop')?.dataset.device,home:nodes[0]?.matches('.sidebar-bottom .sidebar-home'),inside:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight}})()`);
          assert.equal(target.count, 1); assert.equal(target.device, sample === 'remote-tour' ? 'remote' : 'local'); assert.equal(target.inside, true);
          assert.equal(target.home, index === 5, '引导第 5 步亮的是侧栏底部的小房子 Dashboard，别的步不是它');
          if (sample === 'tour' || sample === 'remote-tour') await shot(`${sample}-${index}`);
          if (sample === 'missing-tour-target' && index === 5) await js('document.querySelector("[data-tour=projects]").remove()');
          await click(index === 7 ? '知道了' : '下一步');
        }
        await wait('window.onboardingSample.record().state==="done"');
        assert.equal(await js('window.onboardingSample.calls.filter(row=>row[2]==="POST").length'), postsBefore);
        assert.equal(await js('document.querySelector(".driver-overlay")'), null);
      } else {
        if (sample === 'docs') { await wait('document.body.innerText.includes("不用再选一遍")'); }
        if (sample === 'docs-other') assert.equal(await js('window.onboardingSample.calls.some(row=>row[1]==="file")'), false);
        if (sample === 'receipt') { await click('主窗口'); await wait('document.body.innerText.includes("第一次开口时会读")'); assert.equal(await js('document.querySelector(".onboarding-guide").textContent.includes("已读")'), false); }
        if (sample === 'guide-gone') await wait('window.onboardingSample.record().step==="build"');
        await shot(sample);
        if (sample === 'first') {
          await click('没想法？放入旅行相册草稿');
          assert.equal(await js('document.querySelector(".composer textarea").value'), '我想用三张示例图做一个本地旅行相册。请先聊清功能和做法，等我确认再开始。不读私人照片，也先不发布。');
          assert.equal(await js('window.onboardingSample.calls.some(row=>row[0]==="SEND"||row[2]==="POST")'), false);
          assert.equal(await js('document.body.innerText.includes("回到引导")'), false);
        }
      }
      if (sample.includes('receipt-history') || sample === 'build-history') {
        if (sample.includes('receipt-history') && !sample.endsWith('-late')) await wait('[...document.querySelectorAll(".onboarding")].some(n=>n.checkVisibility())');
        await click('主窗口');
        if (sample.endsWith('-late')) { await wait('[...document.querySelectorAll(".conversation-content .onboarding-guide")].some(n=>n.checkVisibility())'); await js('window.onboardingSample.loadHistory()'); }
        await wait('document.body.innerText.includes("已经说过第一句话")');
        assert.equal(await js('[...document.querySelectorAll(".conversation-content .onboarding-guide")].some(n=>n.checkVisibility())'), false);
        const writesBefore = await js('window.onboardingSample.calls.filter(row=>["POST","PUT","DELETE"].includes(row[2])||row[0]==="SEND").length');
        await click('回到引导');
        await wait('[...document.querySelectorAll(".onboarding")].some(n=>n.checkVisibility())');
        assert.equal(await js('window.onboardingSample.record().state'), 'active');
        assert.equal(await js('window.onboardingSample.record().guide'), 'receipt');
        await shot(sample + '-returned');
        if (sample.endsWith('-late')) { await click('先看一页使用指南'); await wait('document.body.innerText.includes("先记住这几件事")'); await click('知道了，直接聊'); await wait('window.onboardingSample.record().state==="done"'); }
        else { await click('跳过引导'); await wait('window.onboardingSample.record().state==="skipped"'); await click('主窗口'); }
        await wait('[...document.querySelectorAll("[role=log]")].some(n=>n.checkVisibility()&&n.textContent.includes("已经说过第一句话"))');
        assert.equal(await js('[...document.querySelectorAll(".onboarding-guide")].some(n=>n.checkVisibility())'), false);
        assert.equal(await js('window.onboardingSample.calls.filter(row=>["POST","PUT","DELETE"].includes(row[2])||row[0]==="SEND").length'), writesBefore);
      }
      report.cases.push({ sample, record: await js('window.onboardingSample.record()'), calls: await js('window.onboardingSample.calls') });
      await win.webContents.session.clearStorageData(); win.destroy(); win = null;
    }
    assert.deepEqual(report.errors, []);
    console.log('ONBOARDING_LATER ' + JSON.stringify({ samples: report.samples.length, cases: report.cases.length, errors: report.errors }));
  } catch (error) { report.error = error.stack; console.error(error); process.exitCode = 1; }
  finally { if (win && !win.isDestroyed()) win.destroy(); fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); app.exit(process.exitCode || 0); }
};
