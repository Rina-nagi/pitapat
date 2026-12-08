const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');

module.exports = async function ({ repo, scene, storage, output, sample }) {
  const home = path.join(storage, 'native-home'), userData = path.join(storage, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData);
  app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.deepEqual(paths, { home, userData });
  const report = { sample, paths, console: [], requests: [] };
  const requireRepo = createRequire(path.join(repo, 'package.json'));
  const express = requireRepo('express');
  const createFolderScan = requireRepo('./src/lib/project-folder-scan.js');
  const { createProjectsRouter } = requireRepo('./src/routes/projects.js');
  let win, server;
  await app.whenReady();
  try {
    const root = path.join(storage, 'repositories'); fs.mkdirSync(root);
    const repos = ['杏壳游戏', '夜航笔记'].map(name => {
      const dir = path.join(root, name); fs.mkdirSync(dir);
      execFileSync('git', ['init', '-q', dir]);
      return fs.realpathSync(dir);
    });
    const projects = { attachedRepos: () => sample === 'attached' ? repos : [], suggestPrefix: () => 'DEMO' };
    const scanner = createFolderScan({ projects, homeDir: home, ...(sample === 'truncated' ? { dirLimit: 1 } : {}) });
    const web = express();
    web.use((req, res, next) => { if (req.path.startsWith('/api/')) report.requests.push(req.path); next(); });
    web.get('/fixture', (_req, res) => res.json({ root: sample === 'root' ? repos[0] : root }));
    web.use(createProjectsRouter({ projects, projectCandidates: scanner, requireToken: (_req, _res, next) => next() }));
    web.use(express.static(path.join(repo, 'desktop/renderer/public')));
    web.use(express.static(scene));
    server = await new Promise(resolve => { const listener = web.listen(0, '127.0.0.1', () => resolve(listener)); });
    win = new BrowserWindow({ show: false, useContentSize: true, width: 1100, height: 760, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async predicate => {
      for (let i = 0; i < 150; i++) { if (await js(predicate)) return; await new Promise(resolve => setTimeout(resolve, 20)); }
      throw Error(`Not ready: ${predicate}; ${await js('document.body.innerText')}`);
    };
    await win.loadURL(`http://127.0.0.1:${server.address().port}`);
    report.initialStorage = await js('({local:localStorage.length,session:sessionStorage.length})');
    assert.deepEqual(report.initialStorage, { local: 0, session: 0 });
    await wait('!!document.querySelector(".project-drop-zone button")');
    await js('document.querySelector(".project-drop-zone button").click()');
    await wait('!!document.querySelector("dialog[open]")');
    await js('document.fonts.ready');
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await new Promise(resolve => setTimeout(resolve, 120));
    report.text = await js('document.querySelector("dialog").innerText');
    report.geometry = await js(`({viewport:[innerWidth,innerHeight],dialog:document.querySelector('dialog').getBoundingClientRect().toJSON(),overflow:document.documentElement.scrollWidth>innerWidth})`);
    assert.deepEqual(report.geometry.viewport, [1100, 760]); assert.equal(report.geometry.overflow, false);
    if (sample !== 'root') {
      assert.match(report.text, { list: /这个文件夹下面找到 2 个仓库/, attached: /都加过了/, truncated: /文件夹太多，只看了一部分/ }[sample]);
      fs.writeFileSync(path.join(output, `${sample}.png`), (await win.webContents.capturePage()).toPNG());
    }
    if (sample === 'list') {
      assert.equal(await js('document.querySelectorAll(".project-candidate").length'), 2);
      report.chosen = await js('document.querySelectorAll(".project-candidate h3")[1].textContent');
      await js('document.querySelectorAll(".project-candidate button")[1].click()');
      await wait('!!document.querySelector("input[aria-label=名字]")');
      assert.equal(await js('document.querySelector("input[aria-label=名字]").value'), report.chosen);
      assert.equal(await js('!!document.querySelector(".project-folder-scan-dialog")'), false);
    } else if (sample === 'root') {
      assert.equal(await js('document.querySelector("input[aria-label=名字]").value'), '杏壳游戏');
      assert.equal(await js('!!document.querySelector(".project-folder-scan-dialog")'), false);
    } else {
      await js('document.querySelector("[aria-label=关闭查找结果]").click()');
      await wait('!document.querySelector("dialog")');
    }
    assert.equal(report.requests.filter(route => route === '/api/projects/folder-scan').length, 1);
    assert.equal(report.console.some(item => item.level === 'error'), false, JSON.stringify(report.console));
  } catch (error) { report.error = error.stack; }
  finally {
    fs.writeFileSync(path.join(output, `${sample}.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
    win?.destroy(); if (server) await new Promise(resolve => server.close(resolve));
    app.exit(report.error ? 1 : 0);
  }
};
