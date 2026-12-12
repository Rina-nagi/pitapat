const assert = require('node:assert/strict');

const section = 'document.querySelector("#settings-mcp-title").closest("section")';
const dialog = 'document.querySelector("dialog.mcp-edit-dialog")';

exports.width = name => name === 'mcp-narrow' ? 920 : null;

exports.run = async function mcpScene(name, { win, js, click, waitFor, delay, report }) {
  const part = name.slice('mcp-'.length);
  const has = text => `!!document.body.innerText.includes(${JSON.stringify(text)})`;
  const press = async (scope, text) => {
    await js(`(()=>{const b=[...${scope}.querySelectorAll('button')].find(n=>n.textContent.trim()===${JSON.stringify(text)}||n.getAttribute('aria-label')===${JSON.stringify(text)});if(!b)throw Error('button missing: '+${JSON.stringify(text)});b.click()})()`);
    await delay(60);
  };
  const fill = async (selector, value) => {
    await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(Object.getPrototypeOf(n),'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    await delay(30);
  };
  const fillLast = async (prefix, value) => {
    await js(`(()=>{const all=document.querySelectorAll(${JSON.stringify(`input[id^="${prefix}"]`)}),n=all[all.length-1];Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    await delay(30);
  };
  const centre = async selector => js(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`);
  const openGlobal = async () => {
    await click('[aria-label="全局设置"]');
    await waitFor('!!document.querySelector("#settings-mcp-title")');
    await js(`${section}.scrollIntoView({block:"start"})`);
  };
  const openWorkspace = async () => {
    await click('[aria-label="设置杏色小桌子工作区"]');
    await click('#workspace-settings-tab-mcp');
    await waitFor('!!document.querySelector("#workspace-settings-panel-mcp .mcp-tab-actions")');
  };
  const listed = () => waitFor(`!!${section}.querySelector(".mcp-list")`);
  const edit = async id => { await listed(); await click(`[aria-label="编辑 ${id}"]`); await waitFor(`!!${dialog}`); };
  const add = async () => { await listed(); await press(`${section}.querySelector(".settings-section-heading")`, '添加'); await waitFor(`!!${dialog}`); };

  if (part === 'window') {
    await click('[data-window="codex"] .window-select');
    await click('[aria-label="窗口设置"]'); await waitFor('!!document.querySelector(".window-settings")');
    await click('#settings-tab-tools');
    assert.equal(await js('document.querySelector(".window-settings").innerText.includes("带上本机 MCP")'), false);
    assert.equal(await js('document.querySelector(".window-settings").innerText.includes("KimiCU")'), true);
    report.checks.push('window tools tab keeps KimiCU and has no local MCP row');
    return;
  }
  if (part.startsWith('ws')) {
    await openWorkspace();
    if (part === 'ws-add') { await press('document.querySelector("#workspace-settings-panel-mcp")', '添加'); await waitFor(`!!${dialog}`); assert.equal(await js(`${dialog}.innerText.includes("（当前）")`), true); }
    report.checks.push('workspace MCP tab ' + part);
    return;
  }
  await openGlobal();
  if (part === 'loading') await waitFor(has('正在读取…'));
  else if (part === 'unavailable') { await waitFor(has('读取失败：连不上后台。')); assert.equal(await js(`[...${section}.querySelectorAll('button')].some(n=>n.textContent.trim()==='添加')`), false); }
  else if (part === 'empty') await waitFor(has('还没有添加 MCP。'));
  else await listed();
  if (part === 'saved') { await edit('notion'); await fill('#mcp-args', '-y\n@notionhq/notion-mcp-server@latest'); await press(dialog, '保存'); await waitFor(has('已保存「notion」。')); }
  if (part === 'delete') { await edit('github'); await press(dialog, '删除此 MCP'); await waitFor(has('无法恢复。')); }
  if (part === 'add-command') {
    await add(); await fill('#mcp-name', 'linear'); await fill('#mcp-command', 'npx'); await fill('#mcp-args', '-y\nmcp-remote');
    await press(dialog, '添加环境变量'); await fillLast('mcp-env-name-', 'LINEAR_API_KEY'); await fillLast('mcp-env-value-', 'sample-value');
    await js(`[...${dialog}.querySelectorAll('.mcp-workspace-picks input')][0].click()`); await delay(30);
  }
  if (part === 'add-url') {
    await add(); await fill('#mcp-name', 'context7'); await press(dialog, '网址'); await fill('#mcp-url', 'https://mcp.context7.com/mcp');
    await js(`[...${dialog}.querySelectorAll('.mcp-workspace-picks input')].slice(0,2).forEach(n=>n.click())`); await delay(30);
  }
  if (part === 'edit' || part === 'edit-end') { await edit('notion'); if (part === 'edit-end') await js(`${dialog}.querySelector(".ui-dialog-body").scrollTop=1e6`); }
  if (part === 'errors') {
    await add(); await press(dialog, '网址'); await fill('#mcp-name', 'Notion'); await fill('#mcp-url', 'http://mcp.example.com/notion');
    await waitFor(has('已经有「notion」了，换个名字。'));
  }
  if (part === 'auth-wait') { await press(section, '在浏览器中授权'); await waitFor(has('请在浏览器中完成授权…')); }
  if (part === 'auth-ok') await waitFor(has('已授权。'));
  if (part === 'auth-fail') await waitFor(has('重新授权'));
  if (part === 'auth-server') assert.equal(await js(`[...${section}.querySelectorAll('button')].some(n=>n.textContent.includes('授权'))`), false);
  if (part === 'upgrade') { await waitFor(has('已从 Claude Code 导入 3 个。')); assert.equal(await js('settingsFixture.calls.filter(c=>c.route==="/api/mcp/external/import-notice/seen").length'), 1); }
  if (part === 'narrow') report.mcpWidth = await js(`Math.round(${section}.getBoundingClientRect().width)`);
  if (part === 'controls') {
    await js(`[...${section}.querySelectorAll('[role=switch]')][3].click()`); await delay(60);
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js(`[...${section}.querySelectorAll('[role=switch]')][1].focus()`);
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    assert.equal(await js('document.activeElement.matches(\'[aria-label="编辑 notion"]:focus-visible\')'), true);
    const point = await centre('[aria-label="编辑 elevenlabs"]');
    win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
    await waitFor('!!document.querySelector(".ui-tooltip")');
  }
  report.checks.push('global MCP section ' + part);
};
