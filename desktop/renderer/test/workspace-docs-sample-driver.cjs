const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = async ({ scene, output, run, name, connection, workspaceId, workDir, sourceHome }) => {
  const home = path.join(run, 'home'), data = path.join(run, 'data'); fs.mkdirSync(home); fs.mkdirSync(data);
  app.setPath('home', home); app.setPath('userData', data);
  assert.equal(app.getPath('home'), home); assert.equal(app.getPath('userData'), data);
  const report = { name, errors: [], checks: [] }, width = name === 'narrow' ? 1100 : 1280, height = name === 'narrow' ? 720 : 800;
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width, height, useContentSize: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on('console-message', event => { if (event.level === 'error') report.errors.push(event.message); });
  const js = code => win.webContents.executeJavaScript(code, true), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async expression => { for (let i = 0; i < 160; i++) { if (await js(expression)) return; await delay(25); } throw Error('Missing: ' + expression + '\n' + await js('document.body.innerText')); };
  const click = async (label, scope = 'document') => { const find = `[...${scope}.querySelectorAll('button')].find(n=>n.textContent.trim()===${JSON.stringify(label)}&&!n.disabled)`; await wait(`!!(${find})`); await js(`(${find}).click()`); await delay(50); };
  const tab = async id => { await js(`document.querySelector('#workspace-settings-tab-${id}').click()`); await delay(50); };
  const row = title => `document.querySelector('.workspace-doc-row[aria-label=${JSON.stringify(title)}]')`;
  const type = async value => { await js(`(()=>{const n=document.querySelector('#workspace-doc-content');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event('input',{bubbles:true}));})()`); await delay(30); };
  const edit = async (title, value) => { await click('现在去写', row(title)); await wait('document.querySelector("#workspace-doc-content") && !document.querySelector("#workspace-doc-content").disabled'); await type(value); await click('保存草稿'); await wait('!document.querySelector(".workspace-doc-editor")'); };
  const save = async () => { await click('保存这次选择'); await wait('!document.querySelector(".workspace-doc-save button").hasAttribute("aria-busy")'); await delay(100); };
  const choose = async file => { await click('选已有文件', row('SP 第一段')); await wait('!!document.querySelector(".workspace-doc-picker .file-tile")'); await click(file, 'document.querySelector(".workspace-doc-picker")'); await click('用这份'); };
  try {
    await win.loadFile(path.join(scene, 'index.html'));
    await wait('typeof window.docsBoot === "function"');
    assert.deepEqual(await js('window.docsStorageBefore'), { local: 0, session: 0 });
    await js(`window.docsBoot(${JSON.stringify({ name, connection, workspaceId })})`);
    await wait('document.querySelectorAll(".workspace-doc-row").length===6 && !document.querySelector(".workspace-docs").innerText.includes("正在读取")');
    await tab('prompt');
    if (name.endsWith('files')) {
      await click('选已有文件', row('SP 第一段'));
      await wait('!!document.querySelector(".workspace-doc-picker .file-tile")');
      if (name === 'remote-files') { await js(`(()=>{const n=document.querySelector('#workspace-doc-source-device');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(n,'remote');n.dispatchEvent(new Event('change',{bubbles:true}));})()`); await wait('document.querySelector(".workspace-doc-picker").innerText.includes("workbook.md")'); }
    } else if (name.endsWith('editor')) {
      await click('现在去写', row(name === 'base-editor' ? 'SP 第三段' : 'SP 第一段'));
      await wait('document.querySelector("#workspace-doc-content") && !document.querySelector("#workspace-doc-content").disabled');
      if (name === 'template-editor') await click('点击使用模版编辑');
      assert.equal(await js('document.querySelector(".workspace-doc-editor").closest("form")'), null);
      assert.equal(await js('document.querySelectorAll("form form").length'), 0);
      report.checks.push('editor outside settings form; no nested forms');
    } else if (name === 'http') {
      const disk = file => fs.readFileSync(path.join(workDir, file), 'utf8');
      await edit('SP 第二段', '关于你：完整原文\n');
      assert.equal(fs.existsSync(path.join(workDir, 'USER.md')), false, 'draft did not write');
      await save(); assert.equal(disk('USER.md'), '关于你：完整原文\n');
      await choose('source.md'); await wait('!document.querySelector(".workspace-doc-picker")');
      assert.equal(fs.existsSync(path.join(workDir, 'SYSTEM.md')), false); await save();
      assert.equal(disk('SYSTEM.md'), fs.readFileSync(path.join(sourceHome, 'source.md'), 'utf8'));
      await edit('SP 第三段', '我的第三段'); await save(); assert.equal(disk('BASE-PROMPT.md'), '我的第三段');
      await click('恢复成 App 自带的', row('SP 第三段')); await click('恢复成 App 自带的', 'document.querySelector(".ui-confirm-dialog")'); await save();
      assert.equal(fs.existsSync(path.join(workDir, 'BASE-PROMPT.md')), false);
      assert.match(await js(`${row('SP 第三段')}.innerText`), /App 自带/);
      report.checks.push('real HTTP user PUT/source copy/base PUT+DELETE+app source');
      for (const [file, expected] of [['unreadable.md', '没有权限读'], ['deleted.md', '文件刚被删除'], ['gbk.md', '读不出来的字']]) {
        await click('选已有文件', row('SP 第一段')); await wait('!!document.querySelector(".workspace-doc-picker .file-tile")');
        await click(file, 'document.querySelector(".workspace-doc-picker")');
        if (file === 'deleted.md') fs.unlinkSync(path.join(sourceHome, file));
        const before = await js('docsFixture.calls.filter(c=>c.method!=="GET").length');
        await click('用这份'); await wait(`document.querySelector('.workspace-doc-picker').innerText.includes(${JSON.stringify(expected)})`);
        const message = await js('document.querySelector(".workspace-doc-picker [role=alert]").textContent');
        assert.equal(message.includes(sourceHome), false); assert.equal(message.includes(workDir), false);
        assert.equal(await js('docsFixture.calls.filter(c=>c.method!=="GET").length'), before);
        assert.equal(await js('document.querySelector(".workspace-doc-save button").disabled'), true);
        await click('取消', 'document.querySelector(".workspace-doc-picker")');
      }
      report.checks.push('unreadable/deleted/GBK rejected without writes or path leak');
      await edit('SP 第一段', '批量第一段'); await edit('SP 第二段', '批量第二段'); await edit('AGENTS.md', '批量手册');
      const before = await js('docsFixture.calls.filter(c=>c.method!=="GET").length');
      assert.notEqual(disk('SYSTEM.md'), '批量第一段');
      await save(); assert.equal(disk('SYSTEM.md'), '批量第一段'); assert.equal(disk('USER.md'), '批量第二段'); assert.equal(disk('AGENTS.md'), '批量手册');
      assert.equal(await js('docsFixture.calls.filter(c=>c.method!=="GET").length'), before + 3);
      assert.ok(fs.readdirSync(path.join(workDir, '.mousecrew/doc-history')).length >= 3);
      fs.symlinkSync('AGENTS.md', path.join(workDir, 'CLAUDE.md'));
      await js('window.docsFixture.mount()'); await wait('!!document.querySelector(".workspace-docs")'); await tab('prompt'); await wait('document.querySelector(".workspace-docs").innerText.includes("软链")');
      assert.equal(await js(`[...${row('CLAUDE.md')}.querySelectorAll('button')].every(n=>n.disabled)`), true);
      report.checks.push('three-block one-save disk and backups verified; symlink disables all writes');
      await edit('SP 第二段', '未保存的关闭确认');
      await js('document.querySelector("[aria-label=关闭工作区设置]").click()'); await wait('document.querySelector("#workspace-doc-discard-title")');
      await click('取消', 'document.querySelector(".ui-confirm-dialog")');
      await tab('basic'); await click('保存名字', 'document.querySelector(".workspace-settings-dialog")'); await wait('document.querySelector("#workspace-doc-discard-title")');
      assert.equal(await js('docsFixture.nameSaves'), 0); await click('取消', 'document.querySelector(".ui-confirm-dialog")'); await tab('prompt');
      await click('现在去写', row('SP 第二段')); await wait('document.querySelector("#workspace-doc-content") && !document.querySelector("#workspace-doc-content").disabled');
      win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      await js('document.querySelector("#workspace-doc-content").focus()');
      for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) });
      await delay(80); assert.equal(await js('docsFixture.nameSaves'), 0); assert.equal(await js('!!document.querySelector(".workspace-doc-editor")'), true);
      await js('document.querySelector("[aria-label=关闭说明书编辑]").click()'); await wait('!!document.querySelector("#workspace-doc-editor-confirm")'); await click('放弃编辑');
      assert.equal(await js('!!document.querySelector(".workspace-settings-dialog")'), true);
      await click('取消，回会话'); await wait('!document.querySelector(".workspace-settings-dialog")'); assert.equal(disk('USER.md'), '批量第二段');
      report.checks.push('close/name-save confirmation, real Enter, editor dirty close and cancel no write');
      await js('window.docsFixture.mount()'); await wait('document.querySelectorAll(".workspace-doc-row").length===6'); await tab('prompt');
    }
    if (!name.endsWith('files') && !name.endsWith('editor')) {
      await js('(()=>{const body=document.querySelector(".workspace-settings-dialog .settings-tab-pages"); const docs=document.querySelector(".workspace-docs");body.scrollTop += docs.getBoundingClientRect().top-body.getBoundingClientRect().top;})()');
      if (['main-agent', 'not-main'].includes(name)) { await js(`(()=>{const body=document.querySelector(".workspace-settings-dialog .settings-tab-pages");body.scrollTop += ${row('SP 第三段')}.getBoundingClientRect().top-body.getBoundingClientRect().top;})()`); assert.equal(await js(`${row('主 agent 提示词')}.querySelector('[role=switch]').getAttribute('aria-checked')`), 'true'); }
      if (name === 'narrow') { await js('(()=>{const n=document.querySelector(".workspace-settings-dialog .settings-tab-pages");n.scrollTop=n.scrollHeight;})()'); assert.equal(await js('(()=>{const r=document.querySelector(".workspace-doc-save").getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight})()'), true); }
    }
    await js('document.fonts.ready'); await delay(100);
    report.viewport = await js('({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth})');
    assert.deepEqual(report.viewport, { width, height, overflow: false });
    assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
    fs.writeFileSync(path.join(output, `${name}.png`), (await win.webContents.capturePage()).toPNG());
    console.log('DOCS_SCENE_OK ' + name);
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { fs.writeFileSync(path.join(output, `${name}.json`), JSON.stringify(report, null, 2)); win.destroy(); app.exit(report.error ? 1 : 0); }
};
