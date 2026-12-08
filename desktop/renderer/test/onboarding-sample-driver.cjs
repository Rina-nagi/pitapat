const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async ({ scene, output, suite }) => {
  const home = path.join(scene, 'home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(process.env.HOME, paths.home); assert.equal(paths.userData, userData);
  const report = { paths, samples: [], errors: [], login: null, apiReturn: null, regression: [] };
  app.on('window-all-closed', () => {}); await app.whenReady();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let win;
  try {
    const scenes = suite === 'factory' ? ['workspace'] : suite === 'rev2' ? ['login-dialog', 'login-default', 'login-saved-api', 'login-saved-unknown', 'retry-model-needs_key', 'retry-model-unknown_host', 'retry-workspace-needs_key', 'retry-workspace-unknown_host'] : ['device', 'remote', 'tailscale', 'ssh', 'failure-needs_key', 'failure-unknown_host', 'failure-unreachable', 'failure-no_backend', 'remote-ready', 'workspace', 'model', 'remote-model', 'login', 'login-dialog', 'api', 'api-settings', 'docs'];
    for (const width of suite === 'rev2' || suite === 'factory' ? [1280] : [1280, 1100]) for (const sample of width === 1100 ? ['device', 'model'] : scenes) {
      win = new BrowserWindow({ show: false, width, height: 800, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, partition: `onboarding-${sample}-${width}` } });
      win.webContents.on('console-message', event => { if (event.level === 'error') report.errors.push({ sample, message: event.message }); });
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async expression => { for (let i = 0; i < 150; i++) { if (await js(expression)) return; await delay(30); } throw Error('Timed out: ' + expression + ': ' + await js('document.body.innerText')); };
      const click = async text => {
        const selector = `[...document.querySelectorAll('button')].find(n=>n.checkVisibility()&&n.textContent.trim()===${JSON.stringify(text)})`;
        await wait(`!!(${selector}) && !(${selector}).disabled`); await js(`(${selector}).click()`); await delay(80);
      };
      await win.loadFile(path.join(scene, 'app.html'), { query: { scene: sample } });
      await wait('!!document.querySelector(".onboarding h1")');
      assert.equal(await js('window.storageBefore'), 0, 'each scene starts with empty storage');
      if (['remote', 'tailscale', 'ssh', 'remote-ready'].includes(sample) || sample.startsWith('failure-')) {
        await click('另一台设备（服务器等） →');
        if (sample === 'tailscale') { await click('两台都在 Tailscale 里'); await wait('document.querySelector(".onboarding").textContent.includes("备用电脑")'); }
        else if (sample !== 'remote') {
          await click('输入 SSH 地址');
          await js(`(()=>{const n=document.querySelector('#onboarding-ssh');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,'user@server.example');n.dispatchEvent(new Event('input',{bubbles:true}));})()`); await delay(60);
          if (sample !== 'ssh') await click('连接');
        }
      }
      if (sample === 'model' || sample === 'remote-model') await wait('!!document.querySelector(".onboarding-options button")');
      if (sample.startsWith('login-')) { await click('登录'); await wait('!!document.querySelector(".login-shell[open]")'); assert.match(await js('document.querySelector(".login-shell").innerText'), sample.startsWith('login-saved-') ? /工作区已保存开窗配置/ : /选择工作区/); }
      if (sample.startsWith('login-saved-')) {
        await click('创建Saved');
        await wait('document.body.innerText.includes("重读建窗结果")');
        assert.equal(await js('window.onboardingSample.record().step'), 'model');
        assert.equal(await js('window.onboardingSample.record().model'), null);
        if (sample === 'login-saved-unknown') {
          assert.equal(await js('[...document.querySelectorAll("button")].some(n=>n.checkVisibility()&&n.textContent.trim()==="允许这个主窗用 API")'), false);
          await js('window.onboardingSample.confirmCredentials()'); await click('重读建窗结果');
        }
        await wait('document.body.innerText.includes("允许这个主窗用 API")');
        assert.equal(await js('window.onboardingSample.record().step'), 'model');
      }
      if (sample === 'api-settings') {
        await wait('!!document.querySelector(".onboarding-options button")'); await click('API 去设置单独填');
        await wait('[...document.querySelectorAll(".device-keys")].some(n=>n.checkVisibility())');
        await wait('document.body.innerText.includes("保存了钥匙也不等于同意调用")');
      }
      await js('document.fonts.ready'); await delay(180);
      const bounds = await js(`(()=>{const scope=[...document.querySelectorAll('.onboarding,.device-page')].find(n=>n.checkVisibility());return{onboardingCount:document.querySelectorAll('.onboarding').length,overflow:document.documentElement.scrollWidth>innerWidth,sidebarVisible:[...document.querySelectorAll('.sidebar')].some(n=>n.checkVisibility()),heading:scope?.querySelector('h1,h2')?.textContent||'',buttons:[...scope?.querySelectorAll('button')||[]].filter(n=>n.checkVisibility()).map(n=>{const r=n.getBoundingClientRect();return{text:n.textContent.trim(),inside:r.left>=0&&r.right<=innerWidth,reachable:r.top<innerHeight&&r.bottom>0}})}})()`);
      assert.equal(bounds.overflow, false); assert.equal(bounds.sidebarVisible, true); assert.equal(bounds.onboardingCount, sample === 'api-settings' ? 0 : 1);
      assert.equal(bounds.buttons.every(button => button.inside), true);
      if (suite === 'factory') assert.deepEqual(bounds.buttons.filter(button => button.text.includes('建议当主 agent')).map(button => button.text), ['Companion建议当主 agent']);
      const file = `${sample}-${width}.png`; fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage()).toPNG());
      report.samples.push({ sample, width, file, ...bounds });
      if (sample === 'tailscale') assert.equal(await js('window.onboardingSample.calls.filter(row=>row[0]==="tailscale").length'), 1);
      if (sample === 'api-settings') {
        const before = await js('window.onboardingSample.modelReads()'); await click('回到引导'); await wait('!!document.querySelector(".onboarding-options button")');
        const after = await js('window.onboardingSample.modelReads()'); assert.ok(after > before);
        const calls = await js('window.onboardingSample.calls.filter(row=>row[1]==="/api/login/providers")'); assert.ok(calls.every(row => row[0] === 'remote'));
        report.apiReturn = { before, after, calls, record: await js('window.onboardingSample.record()') };
      }
      if (sample === 'login-dialog' || sample === 'login-default') {
        await click('继续'); await click('继续'); await click('继续');
        await wait('document.querySelector(".login-shell").innerText.includes("新建窗口")');
        await click('新建窗口'); await wait('!!document.querySelector(".onboarding h1") && document.querySelector(".onboarding h1").textContent==="给 Claude 配说明书"');
        report.login = await js('window.onboardingSample.record()'); assert.equal(report.login.mainWindowId, 'sample-main'); assert.equal(report.login.model.claudeAccountId, sample === 'login-default' ? '' : 'account-sample');
        report.regression.push({ sample, record: report.login });
      }
      if (sample.startsWith('login-saved-')) {
        await click('允许这个主窗用 API'); await wait('window.onboardingSample.record().step==="docs"');
        const record = await js('window.onboardingSample.record()');
        assert.equal(record.mainWindowId, 'sample-main'); assert.equal(record.model.authType, 'api_key'); assert.equal(record.model.metered, true);
        const starts = await js('window.onboardingSample.calls.filter(row=>row[0]==="login-body")');
        assert.deepEqual(starts, [['login-body', { workspaceId: 'companion' }]]);
        report.regression.push({ sample, record, starts });
      }
      if (sample.startsWith('retry-')) {
        const before = await js('window.onboardingSample.calls.filter(row=>row[0]==="remote"&&["/api/login/providers","/api/workspaces"].includes(row[1]))');
        assert.deepEqual(before, []);
        await click('再试一次'); await wait('!!document.querySelector(".onboarding-options button")');
        const retries = await js('window.onboardingSample.calls.filter(row=>row[0]==="retry")'); assert.deepEqual(retries, [['retry', 'remote']]);
        const after = await js('window.onboardingSample.calls.filter(row=>row[0]==="remote"&&["/api/login/providers","/api/workspaces"].includes(row[1]))');
        assert.deepEqual(after, [['remote', sample.startsWith('retry-model-') ? '/api/login/providers' : '/api/workspaces', 'GET']]);
        report.regression.push({ sample, retries, after });
      }
      await win.webContents.session.clearStorageData(); win.destroy(); win = null;
    }
    assert.deepEqual(report.errors, []);
    console.log(JSON.stringify({ paths, samples: report.samples.length, login: report.login, apiReturn: report.apiReturn, regression: report.regression, errors: report.errors }));
  } catch (error) { report.error = error.stack; console.error(error); process.exitCode = 1; }
  finally { if (win && !win.isDestroyed()) win.destroy(); fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); app.exit(process.exitCode || 0); }
};
