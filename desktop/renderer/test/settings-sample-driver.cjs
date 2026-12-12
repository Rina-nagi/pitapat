const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const mcp = require('./settings-sample-mcp.cjs');
const voice = require('./settings-sample-voice.cjs');
module.exports = async function ({ scene, output, run, name }) {
  const home = path.join(run, 'home'), data = path.join(run, 'data'); fs.mkdirSync(home); fs.mkdirSync(data);
  app.setPath('home', home); app.setPath('userData', data);
  assert.equal(app.getPath('home'), home); assert.equal(app.getPath('userData'), data);
  const report = { name, paths: { home, userData: data }, console: [], checks: [] };
  await app.whenReady();
  const mobile = name.startsWith('mobile'), width = mobile ? 390 : mcp.width(name) ?? voice.width(name) ?? 1100, height = mobile ? 844 : 900;
  const win = new BrowserWindow({ show: false, width, height, useContentSize: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
  const js = code => win.webContents.executeJavaScript(code, true);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const waitFor = async condition => { for (let i = 0; i < 150; i++) { if (await js(condition)) return; await delay(20); } throw Error('Missing: ' + condition + '\n' + await js('document.body.innerText')); };
  const click = async selector => { await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(60); };
  const clickText = async value => { await js(`(()=>{const button=[...document.querySelectorAll('button')].find(n=>n.textContent.trim()===${JSON.stringify(value)});if(!button)throw Error('button missing');button.click()})()`); await delay(60); };
  const input = async (selector, value) => { await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event('input',{bubbles:true}))})()`); await delay(30); };
  const tab = id => click(`#workspace-settings-tab-${id}`);
  const uploadAvatar = async () => {
    await click('.workspace-settings-dialog .editable-avatar'); await waitFor('!!document.querySelector(".avatar-dialog")');
    await js(`(async()=>{const c=document.createElement('canvas');c.width=c.height=32;const x=c.getContext('2d');x.fillStyle='orange';x.fillRect(0,0,32,32);const blob=await new Promise(resolve=>c.toBlob(resolve));const dt=new DataTransfer();dt.items.add(new File([blob],'avatar.png',{type:'image/png'}));const picker=document.querySelector('.avatar-dialog input[type=file]');picker.files=dt.files;picker.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await waitFor('!!document.querySelector(".avatar-crop.has-image")'); await clickText('保存头像');
    await waitFor('!document.querySelector(".avatar-dialog")');
  };
  const mobileWorkspaceScene = async scene => {
    if (scene === 'window') {
      await js(`document.querySelectorAll('.mobile-window')[0].click()`);
      await waitFor('!!document.querySelector(".mnav-current .assistant-message img") && !document.querySelector(".mnav-under")');
      await click('[aria-label="窗口菜单"]'); await clickText('窗口设置'); await waitFor('!!document.querySelector(".mobile-window-workspace")');
      report.checks.push('mobile window settings shows the workspace row'); return;
    } else if (scene === 'list') return;
    else await click('[aria-label="杏色小桌子 的工作区设置"]');
    await waitFor('!!document.querySelector(".workspace-settings-dialog #workspace-settings-name")');
    if (scene === 'basic-edge') {
      const longName = '这是一个用于检查窄屏截断与换行的六十个字超长中文工作区名称展示示例零一二三四五六七八九十';
      await input('#workspace-settings-name', longName); await clickText('保存名字');
      await click(`[aria-label="${longName} 的工作区设置"]`);
      await waitFor('!!document.querySelector(".workspace-settings-dialog #workspace-settings-name")');
    }
    if (['side', 'model', 'prompt', 'prompt-discard', 'data', 'data-confirm'].includes(scene)) await tab(scene.split('-')[0]);
    if (scene === 'prompt-discard') {
      await waitFor('!!document.querySelector(".workspace-doc-row")');
      await js(`[...document.querySelector('.workspace-doc-row').querySelectorAll('button')].find(n=>n.textContent.trim()==='现在去写').click()`);
      await waitFor('!!document.querySelector("dialog.workspace-doc-editor textarea")');
      await js(`(()=>{const n=document.querySelector('dialog.workspace-doc-editor textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(n,'改了一半的说明书');n.dispatchEvent(new Event('input',{bubbles:true}))})()`);
      await clickText('保存草稿'); await waitFor('!document.querySelector("dialog.workspace-doc-editor")');
      await click('.workspace-settings-back button'); await waitFor('document.querySelectorAll("dialog[open]").length===2');
    }
    if (scene === 'data-confirm') { await clickText('归档工作区'); await waitFor('document.querySelectorAll("dialog[open]").length===2'); }
    report.checks.push('mobile workspace settings ' + scene);
  };
  try {
    await win.loadFile(path.join(scene, mobile ? 'mobile' : 'desktop', 'index.html'), { query: { scene: name } });
    assert.equal(await js('window.settingsInitialStorage'), 0);
    await waitFor(mobile ? 'document.querySelectorAll(".mobile-window").length===3' : 'document.querySelectorAll(".workspace").length===3');
    if (mobile) {
      await waitFor('document.querySelector("[data-window=side] img").getAttribute("src")==="./assets/terminal-mouse.png"');
      const avatars = await js('[...document.querySelectorAll(".mobile-window img")].map(n=>n.getAttribute("src"))');
      assert.equal(avatars[0], './assets/terminal-mouse.png'); assert.equal(avatars[1], avatars[0]);
      if (name.startsWith('mobile-ws-')) await mobileWorkspaceScene(name.slice('mobile-ws-'.length));
      else if (name.startsWith('mobile-settings-')) {
        await click('[aria-label="Dashboard"]'); await waitFor('!document.querySelector(".mnav-under")'); await clickText('手机设置');
        await waitFor('!document.querySelector(".mnav-under") && !!document.querySelector("#settings-main-agent") && document.querySelectorAll(".settings-archive").length===2');
        if (name !== 'mobile-settings-main') await js('document.querySelector(".settings-archives").scrollIntoView({block:"start"})');
        if (name === 'mobile-settings-restoring') { await js('document.querySelector(".settings-archive button").click()'); await waitFor('document.querySelector(".settings-archive button").getAttribute("aria-busy")==="true"'); }
        report.checks.push('mobile settings page shows main agent and archived workspaces');
      } else {
        await js(`document.querySelectorAll('.mobile-window')[${name === 'mobile-main' ? 0 : 1}].click()`);
        await waitFor('!!document.querySelector(".mnav-current .assistant-message img") && !document.querySelector(".mnav-under")');
        assert.equal(await js('document.querySelector(".mnav-current .assistant-message img").getAttribute("src")'), './assets/terminal-mouse.png');
        report.checks.push('mobile main and side share workspace default portrait');
      }
    } else {
      await click('.inspector-toggle');
      await js('document.querySelector("[data-room=desk] .workspace-toggle").focus()');
      assert.equal(await js('document.querySelectorAll(".workspace-actions button").length'), 6);
      assert.equal(await js('!!document.querySelector(".sidebar-bottom [aria-label=全局设置] ~ .sidebar-add")'), true);
      report.checks.push('workspace settings before plus; global settings before bottom plus');
      if (name.startsWith('mcp-')) await mcp.run(name, { win, js, click, waitFor, delay, report });
      if (name.startsWith('voice-')) await voice.run(name, { win, js, click, waitFor, delay, report });
      if (['workspace', 'workspace-env', 'archive', 'behavior', 'mixed', 'nonlocal'].includes(name)) await click('[aria-label="设置杏色小桌子工作区"]');
      if (name === 'empty') {
        await click('[aria-label="设置空工作区工作区"]');
        assert.equal(await js('document.querySelector(".workspace-settings-dialog .editable-avatar").disabled'), true);
        assert.equal(await js('document.body.innerText.includes("先新建一个窗口，再设置头像")'), true);
      }
      if (name === 'mixed' || name === 'nonlocal') {
        assert.equal(await js('document.querySelector(".workspace-settings-dialog .editable-avatar").disabled'), name === 'nonlocal');
        if (name === 'mixed') {
          assert.equal(await js('document.body.innerText.includes("不在这台电脑上的窗口不跟着换")'), true);
          const before = await js('[...document.querySelectorAll("[data-room=desk] .window-row img")].map(n=>n.getAttribute("src"))');
          await uploadAvatar();
          const after = await js('[...document.querySelectorAll("[data-room=desk] .window-row img")].map(n=>n.getAttribute("src"))');
          assert.equal(after[0], before[0]); assert.equal(after[1], before[1]); assert.ok(after.slice(2).every(src => src.startsWith('blob:')));
          assert.ok(await js('document.querySelector(".workspace-settings-dialog .editable-avatar img").src.startsWith("blob:")'));
        } else assert.equal(await js('document.body.innerText.includes("这个工作区的窗口不在这台电脑上，头像改不了")'), true);
        assert.equal(await js('settingsFixture.avatarReads.some(id=>["remote","terminal"].includes(id))'), false);
        report.checks.push('C-003 local-only avatar requests, mixed upload stays successful, nonlocal portraits unchanged or disabled');
      }
      if (name === 'workspace-env') {
        await waitFor('document.querySelectorAll(".window-env-row input[type=password]").length===2');
        assert.equal(await js('document.querySelector(".workspace-side-limit").innerText.includes("当前 1 / 3")'), true);
        win.webContents.debugger.attach('1.3');
        await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        const enter = async selector => {
          await js(`document.querySelector(${JSON.stringify(selector)}).focus()`);
          await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
          await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
          await delay(60);
        };
        await tab('model'); await input('[id^=window-env-value-]', 'unsaved-sample');
        for (const selector of ['[id^=window-env-name-]', '[id^=window-env-value-]']) {
          await enter(selector);
          assert.equal(await js('!!document.querySelector(".workspace-settings-dialog")'), true);
          assert.equal(await js('document.querySelector("[id^=window-env-value-]").value'), 'unsaved-sample');
          assert.equal(await js('settingsFixture.calls.some(c=>c.method==="PATCH")'), false);
        }
        await tab('basic'); await clickText('取消'); await click('[aria-label="设置杏色小桌子工作区"]');
        await waitFor('document.querySelectorAll(".window-env-row input[type=password]").length===2');
        assert.equal(await js('document.querySelector("[id^=window-env-value-]").value'), 'sample-hidden-alpha');
        await tab('model'); await input('[id^=window-env-value-]', 'discard-on-name-save');
        await tab('basic'); await input('#workspace-settings-name', '名字回车测试'); await enter('#workspace-settings-name');
        await waitFor('!document.querySelector(".workspace-settings-dialog")');
        assert.equal(await js('settingsFixture.calls.filter(c=>c.method==="PATCH").length'), 1);
        assert.equal(await js('settingsFixture.calls.some(c=>c.route.endsWith("/env"))'), false);
        await click('[aria-label="设置名字回车测试工作区"]');
        await waitFor('document.querySelectorAll(".window-env-row input[type=password]").length===2');
        assert.equal(await js('document.querySelector("[id^=window-env-value-]").value'), 'sample-hidden-alpha');
        await input('#workspace-settings-name', '杏色小桌子'); await clickText('保存名字');
        await click('[aria-label="设置杏色小桌子工作区"]');
        await waitFor('document.querySelectorAll(".window-env-row input[type=password]").length===2');
        await tab('side'); await click('[aria-label="增加 杏色小桌子 副窗上限"]');
        await waitFor('document.querySelector(".workspace-side-limit").innerText.includes("当前 1 / 4")');
        await click('[aria-label="减少 杏色小桌子 副窗上限"]');
        await waitFor('document.querySelector(".workspace-side-limit").innerText.includes("当前 1 / 3")');
        await tab('model'); await input('[id^=window-env-value-]', 'saved-sample'); await clickText('保存环境变量');
        await waitFor('document.querySelector(".window-env-settings").innerText.includes("已保存。")');
        assert.equal(await js('document.querySelector(".workspace-settings-dialog .settings-tab-pages > [role=alert]")'), null);
        await tab('basic'); await clickText('取消'); await click('[aria-label="设置杏色小桌子工作区"]');
        await waitFor('document.querySelector("[id^=window-env-value-]")?.value === "saved-sample"');
        await tab('model'); await input('[id^=window-env-value-]', 'sample-hidden-alpha'); await clickText('保存环境变量');
        await waitFor('document.querySelector(".window-env-settings").innerText.includes("已保存。")');
        assert.equal(await js('settingsFixture.calls.filter(c=>c.route?.endsWith("/env")&&c.method==="PUT").length'), 2);
        assert.equal(await js('settingsFixture.calls.filter(c=>c.route?.endsWith("/side-limit")&&c.method==="PUT").length'), 2);

        assert.equal(await js('document.body.innerText.includes("sample-hidden-")'), false);
        report.checks.push('two masked env inputs; real Enter in name/value preserves draft; name Enter saves; cancel and name-save discard env drafts; real App env PUT/reopen GET and side-limit PUT/readback against synthetic API');
      }
      if (name === 'window-settings') {
        await click('[data-window="codex"] .window-select');
        await click('[aria-label="窗口设置"]'); await waitFor('!!document.querySelector(".window-settings")');
        assert.equal(await js('document.querySelector(".window-settings").innerText.includes("环境变量")'), false);
        assert.equal(await js('settingsFixture.envReads.length'), 0);

        await click('#settings-tab-wake');
        await js('document.querySelector(".settings-tab-pages").scrollTop = document.querySelector(".settings-tab-pages").scrollHeight');
        report.checks.push('old window settings has no environment block or GET; bottom of life settings shown');
      }
      if (name === 'board-settings') {
        await click('[aria-label="Dashboard"]');
        await js('[...document.querySelectorAll(".dashboard-card")].find(n=>n.textContent.includes("项目与线程")).click()');
        await waitFor('!!document.querySelector(".board-nav")'); await clickText('设置');
        await waitFor('!!document.querySelector(".board-settings .setting-box input")');
        assert.equal(await js('document.querySelector(".board-page").innerText.includes("副窗")'), false);
        assert.equal(await js('!!document.querySelector(".stepper,.cap-table")'), false);
        report.checks.push('board settings retains project discovery; no side-window copy or controls');
      }
      if (name.startsWith('workspace-tab-')) { await click('[aria-label="设置杏色小桌子工作区"]'); await tab(name.slice('workspace-tab-'.length)); }
      if (name === 'archive') { await tab('data'); await clickText('归档工作区'); await waitFor('document.querySelectorAll("dialog[open]").length===2'); }
      if (name.startsWith('update-')) {
        await click('[aria-label="全局设置"]');
        await waitFor('!!document.querySelector(".settings-archive")');
        await js('document.querySelector(".global-settings-page").scrollTop = document.querySelector(".global-settings-page").scrollHeight');
        await js(`(()=>{const row=[...document.querySelectorAll('.settings-note')].find(n=>n.textContent.startsWith('版本 ')); row.scrollIntoView({block:'center'}); return true})()`);
        const rowVisible = `(() => { const row = [...document.querySelectorAll('.settings-note')].find(n => n.textContent.startsWith('版本 ')); if (!row) return false; const r = row.getBoundingClientRect(); const hit = document.elementFromPoint(Math.round(r.left + 4), Math.round(r.top + r.height / 2)); return !!hit && row.contains(hit); })()`;
        if (!(await js(rowVisible))) { await click('[aria-label="全局设置"]'); await waitFor('!!document.querySelector(".settings-archive")'); }
        await waitFor(rowVisible);
        report.updateRowVisible = await js(rowVisible);
        report.settingsHeadings = await js("[...document.querySelectorAll('.global-settings-page h2')].map(n => n.textContent)");
        report.windowTitle = await js("document.querySelector('.sidebar .identity-name')?.textContent ?? null");
        const expected = { 'update-source': '从源码运行，不自动更新', 'update-latest': '已是最新', 'update-ready': '9.0.2 已下好，没在干活时会问你重启' }[name];
        await waitFor(`document.body.innerText.includes(${JSON.stringify(expected)})`);
        report.updateCopy = expected;
        report.updateRow = await js(`(()=>{const row=[...document.querySelectorAll('.settings-note')].find(n=>n.textContent.startsWith('版本 '));const button=row?.querySelector('button'),note=row?.querySelector('[role=status]');const rect=n=>{const r=n.getBoundingClientRect();return [Math.round(r.left),Math.round(r.top),Math.round(r.right),Math.round(r.bottom)]};const color=n=>getComputedStyle(n).color;return { rowText: row?.innerText, rowRect: row&&rect(row), buttonRect: button&&rect(button), buttonText: button?.innerText, noteRect: note&&rect(note), noteText: note?.innerText, rowWraps: row?row.scrollHeight>row.clientHeight+1:null, rowColor: row&&color(row), noteColor: note&&color(note), buttonColor: button&&color(button), background: getComputedStyle(document.querySelector('.global-settings-page')).backgroundColor, activeElement: document.activeElement?.tagName }; })()`);
        report.checks.push('app update row shows ' + expected);
      }
      if (name === 'global' || name === 'global-archives') { await click('[aria-label="全局设置"]'); await waitFor('!!document.querySelector(".settings-archive")'); if (name === 'global-archives') await js('document.querySelector(".global-settings-page").scrollTop = document.querySelector(".global-settings-page").scrollHeight'); }
      if (name === 'global-archives-pages') {
        await js(`settingsFixture.archivesAll = ${process.env.SAMPLE_ARCHIVES_ALL === '1'}`);
        await click('[aria-label="全局设置"]'); await waitFor('!!document.querySelector(".settings-archive")');
        for (let round = 0; round < 5; round++) {
          const clicked = await js(`(()=>{const b=[...document.querySelectorAll('button')].find(n=>n.textContent.trim()==='更早的归档');if(!b)return false;b.click();return true})()`);
          if (!clicked) break; await delay(200);
        }
        await waitFor('document.querySelectorAll(".settings-archive").length===60');
        await js('document.querySelector(".global-settings-page").scrollTop = document.querySelector(".global-settings-page").scrollHeight'); await delay(100);
      }
      if (name === 'behavior') {
        await input('#workspace-settings-name', '新的小桌子'); await input('#workspace-settings-mouse', '新鼠'); await clickText('保存名字');
        await waitFor('!document.querySelector("dialog") && document.body.innerText.includes("新的小桌子")');
        await click('[aria-label="设置新的小桌子工作区"]');
        await uploadAvatar();
        const portraits = await js('[...document.querySelectorAll("[data-room=desk] .window-row .editable-avatar img")].map(n=>n.src)');
        assert.equal(portraits.length, 2); assert.ok(portraits.every(src => src.startsWith('blob:')));
        assert.equal(await js('document.querySelector("[data-room=other] .window-row img").getAttribute("src").startsWith("data:image/svg+xml,")'), true);
        await tab('data'); await clickText('归档工作区');
        for (const code of ['workspace_busy', 'workspace_queued', 'main_agent_workspace', 'last_workspace', 'window_not_local', 'archive_write_failed']) {
          await js(`settingsFixture.archiveError=${JSON.stringify(code)}`); await clickText('确认归档工作区');
          await waitFor('!!document.querySelector(".ui-confirm-dialog [role=alert]")');
          assert.equal(await js('document.querySelectorAll("dialog[open]").length'), 2);
          assert.equal(await js('!!document.querySelector("[data-room=desk]")'), true);
        }
        await js('settingsFixture.archiveError=null'); await clickText('确认归档工作区');
        await waitFor('!document.querySelector("[data-room=desk]") && !document.querySelector("dialog")');
        await click('[aria-label="全局设置"]'); await waitFor('document.querySelectorAll(".settings-archive").length===2');
        await js(`[...document.querySelectorAll('.settings-archive')].find(n=>n.textContent.includes('新的小桌子')).querySelector('button').click()`);
        await waitFor('!!document.querySelector("[data-room=desk]")');
        await click('.global-settings-page .name-pencil');
        await input('.global-settings-page .editable-name input', '新用户'); await click('.global-settings-page .name-save');
        await waitFor('document.querySelector(".sidebar .identity-name").textContent.includes("新用户")');
        await js(`(()=>{const n=document.querySelector('#settings-main-agent');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(n,'desk');n.dispatchEvent(new Event('change',{bubbles:true}))})()`); await delay(100);
        assert.equal(await js('settingsFixture.calls.filter(c=>c.route==="/api/main-agent"&&c.method==="PUT").length'), 1);
        report.calls = await js('settingsFixture.calls');
        report.checks.push('rename, real AvatarEditor upload, shared portraits, six archive failures stay open, archive removes sidebar, restore returns sidebar, profile shares sidebar, main-agent PUT');
      }
    }
    await js('document.fonts.ready'); await delay(100);
    report.viewport = await js('({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth})');
    assert.equal(report.viewport.width, width); assert.equal(report.viewport.height, height); assert.equal(report.viewport.overflow, false);
    if (name === 'global') {
      report.background = await js('getComputedStyle(document.querySelector(".global-settings-page")).backgroundColor');
    }
    fs.writeFileSync(path.join(output, `${name}.png`), (await win.webContents.capturePage()).toPNG());
    assert.equal(report.console.filter(item => item.level === 'error').length, 0, JSON.stringify(report.console));
    console.log('SCENE_OK ' + name);
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { fs.writeFileSync(path.join(output, `${name}.json`), JSON.stringify(report, null, 2)); win.destroy(); app.exit(report.error ? 1 : 0); }
};
