import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let bundle;
before(async () => {
  bundle = mkdtempSync(path.join(tmpdir(), 'favorite-regression-bundle-'));
  await build({ entryPoints: [path.join(here, 'brain-favorites-entry.jsx')], bundle: true, format: 'esm', outfile: path.join(bundle, 'app.js'), logLevel: 'silent', plugins: [{ name: 'assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true })); } }] });
  cpSync(path.join(here, '../public/assets'), path.join(bundle, 'assets'), { recursive: true });
  writeFileSync(path.join(bundle, 'index.html'), '<!doctype html><html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\';img-src \'self\' data:;font-src \'self\';connect-src \'none\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
});
after(() => { if (bundle) rmSync(bundle, { recursive: true }); });

async function regressionDriver({ buildDir, runtime, scene, output }) {
  const { app, BrowserWindow } = require('electron');
  const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
  const home = path.join(runtime, 'home'), data = path.join(runtime, 'data');
  fs.mkdirSync(data); assert.deepEqual(fs.readdirSync(data), []);
  app.setPath('home', home); app.setPath('appData', path.join(runtime, 'app-data')); app.setPath('userData', data);
  assert.equal(process.env.HOME, home);
  const report = { scene, console: [] }; let win;
  try {
    await app.whenReady();
    win = new BrowserWindow({ width: 1100, height: 800, show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    await win.loadURL('data:text/html,' + encodeURIComponent('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">'));
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async code => { const until = Date.now() + 6000; while (!await js(code)) { if (Date.now() > until) throw Error('Timed out: ' + code + '\n' + await js('document.body.innerText')); await new Promise(resolve => setTimeout(resolve, 20)); } };
    win.webContents.on('console-message', event => { if (['warning', 'error'].includes(event.level)) report.console.push(event.message); });
    await win.loadFile(path.join(buildDir, 'index.html'), { query: { scene } });
    await wait('!!document.querySelector("[aria-label=选择模型]")');
    await js('document.querySelector("[aria-label=选择模型]").click()');
    await wait('!!document.querySelector(".brain-favorites button") && !document.querySelector(".brain-favorites .ui-state-loading")');
    const click = label => js(`[...document.querySelectorAll('.brain-favorites button')].find(node => node.textContent === ${JSON.stringify(label)}).click()`);
    const press = keyCode => { win.webContents.sendInputEvent({ type: 'keyDown', keyCode }); if (keyCode === 'Enter') win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode }); };
    const enterOn = async (open, target) => {
      await js(`document.querySelector('[data-choice=${open}]').click()`);
      await wait(`!!(${target})`);
      await js(`(${target}).focus()`);
      press('Enter');
      await wait(`!document.querySelector('.choice-popover') && document.activeElement !== document.body`);
      return js('document.activeElement.getAttribute("data-choice")');
    };
    if (scene === 'model-focus') {
      press('Escape');
      await wait('!document.querySelector(".choice-popover")');
      report.afterListEnter = await enterOn('model', '[...document.querySelectorAll(".choice-option")].find(node => !node.closest(".brain-favorites") && node.textContent.startsWith("GPT-6 Astra"))');
      report.afterCustomEnter = await enterOn('model', 'document.querySelector("#composer-model")');
      assert.deepEqual([report.afterListEnter, report.afterCustomEnter], ['model', 'model']);
    } else if (scene === 'effort-focus') {
      press('Escape');
      await wait('!document.querySelector(".choice-popover")');
      report.afterEffortEnter = await enterOn('effort', '[...document.querySelectorAll("[aria-label=推理档位列表] .choice-option")].at(-1)');
      assert.equal(report.afterEffortEnter, 'effort');
    } else if (scene === 'pending') {
      await click('GPT-6 AstraChatGPT✓');
      await wait('!!favoriteSample.finishSwitch');
      press('Escape');
      await wait('!document.querySelector(".choice-popover")');
      await js('document.querySelector("[aria-label=选择模型]").click()');
      await js('new Promise(resolve => requestAnimationFrame(resolve))');
      await js('[...document.querySelectorAll(".brain-favorites button")].find(node => node.textContent === "GPT-6 AstraChatGPT✓")?.click()');
      report.beforeReceipt = await js('({posts:favoriteSample.requests.filter(row=>row.method==="POST").length,locked:document.querySelector("[aria-label=选择模型]").disabled})');
      assert.equal(report.beforeReceipt.posts, 1);
      assert.equal(report.beforeReceipt.locked, true);
      await js('favoriteSample.finishSwitch()');
      await wait('!document.querySelector("[aria-label=选择模型]").disabled');
      assert.match(await js('document.body.innerText'), /已保存，等这一轮结束后生效/);
      await js('document.querySelector("[aria-label=选择模型]").click()');
      await wait('!!document.querySelector(".brain-favorites button:not(:disabled)")');
      report.unlocked = true;
    } else {
      await click('添加常用模型');
      await click('ChatGPT · GPT-6 Astra');
      await wait('!!document.querySelector(".brain-favorites [role=alert]") && !document.querySelector("[aria-label=选择模型]").disabled');
      await click('ChatGPT · GPT-6');
      await wait('document.querySelectorAll(".favorite-row").length===2 && !document.querySelector(".brain-favorites .ui-state-loading")');
      report.afterReadFailure = await js('({posts:favoriteSample.requests.filter(row=>row.method==="POST").map(row=>row.body),saved:favoriteSample.saved().map(row=>row.brain.model)})');
      assert.deepEqual(report.afterReadFailure.posts.map(body => body.brain.model), ['gpt-6-astra', 'gpt-6']);
      assert.deepEqual(report.afterReadFailure.saved, ['gpt-6-astra', 'gpt-6']);
    }
    assert.deepEqual(report.console, []);
  } catch (error) { report.error = error.stack; }
  finally { fs.writeFileSync(output, JSON.stringify(report)); win?.destroy(); app.exit(report.error ? 1 : 0); }
}

for (const [scene, title] of [['model-focus', 'real model selector returns focus to its trigger after Enter picks a listed model or saves a custom one'], ['effort-focus', 'real effort menu returns focus to its trigger after Enter picks a level'], ['pending', 'real model controls retain a pending switch lock after Escape and reopening'], ['unconfirmed', 'real model controls preserve a saved favorite when its reread fails before another addition']]) test(title, () => {
  const runtime = mkdtempSync(path.join(tmpdir(), 'favorite-regression-')), home = path.join(runtime, 'home'); mkdirSync(home);
  const output = path.join(runtime, 'report.json');
  writeFileSync(path.join(runtime, 'driver.cjs'), `(${regressionDriver.toString()})(${JSON.stringify({ buildDir: bundle, runtime, scene, output })})`);
  const result = spawnSync(testElectron(), [path.join(runtime, 'driver.cjs')], { env: testElectronEnv({ home, claudeConfig: home, tmp: runtime, searchPath: process.env.PATH }), encoding: 'utf8', timeout: 20000 });
  process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
  const report = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(result.status, 0, `${report.error || result.error || 'Regression failed'}\nRuntime retained: ${runtime}`);
  assert.equal(report.error, undefined);
  console.log(`FAVORITE_REGRESSION ${JSON.stringify(report)}`);
  rmSync(runtime, { recursive: true });
});
