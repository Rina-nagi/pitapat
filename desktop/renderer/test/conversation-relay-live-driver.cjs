const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), assert = require('node:assert/strict');

module.exports = async ({ backend, renderer, output, runtime, versions, scene }) => {
  const home = path.join(runtime, 'home'), appData = path.join(home, 'app-data'), userData = path.join(appData, 'mousecrew-desktop');
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 }); assert.deepEqual(fs.readdirSync(userData), []);
  app.setPath('home', home); app.setPath('appData', appData);
  assert.equal(process.env.HOME, home); assert.equal(process.env.CFFIXED_USER_HOME, home);
  const bin = path.join(home, 'bin'), workDir = path.join(home, 'workspace'), piDir = path.join(userData, 'pi-agent');
  for (const directory of [bin, workDir, piDir]) fs.mkdirSync(directory, { mode: 0o700 });
  for (const name of ['claude', 'kiro-cli', 'codex', 'tailscale']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  const fakePi = path.join(bin, 'pi'), fixture = path.join(backend, 'test/fixtures/pi-fixture.js');
  fs.writeFileSync(fakePi, `#!/usr/bin/env node\nconst {createFakeProcess,piRpc}=require(${JSON.stringify(fixture)});const proc=createFakeProcess({input:'json'});proc.stdout.pipe(process.stdout);process.stdin.pipe(proc.stdin);proc.on('stdin-message',msg=>{if(msg.type==='get_state')proc.say({...piRpc.getState(),id:msg.id});else if(msg.type==='prompt'){proc.say(piRpc.messageEnd('现场回复'));proc.say(piRpc.agentSettled());}else proc.say({type:'response',command:msg.type,success:true,id:msg.id,data:{}});});\n`, { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + process.env.PATH;
  const provider = 'mousecrew-relay-fixture', models = ['sample-a', 'sample-b'];
  const names = scene.includes('long') ? ['长名字'.repeat(20), 'LongWindowNameWithoutAnySpaces'.repeat(4)] : ['样鼠 A', '样鼠 B'];
  fs.writeFileSync(path.join(piDir, 'auth.json'), JSON.stringify({ [provider]: { type: 'api_key', key: 'fixture-not-a-credential' } }), { mode: 0o600 });
  fs.writeFileSync(path.join(piDir, 'models.json'), JSON.stringify({ providers: { [provider]: { name: '现场模型', mousecrewManaged: true, baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', models: models.map(id => ({ id, name: id, contextWindow: 200000, maxTokens: 8192 })) } } }), { mode: 0o600 });
  fs.writeFileSync(path.join(userData, 'agents.json'), JSON.stringify({ workspaces: [{ id: 'companion', displayName: '陪伴', mouseName: '样鼠', workDir }], agents: models.map((model, index) => ({ id: `relay-${index ? 'b' : 'a'}`, displayName: names[index], workspace: 'companion', transport: 'local', runner: 'pi', workDir, permissions: 'never', localMcp: false, kimiCu: false, pi: { provider, model, command: [fakePi], extensions: [], args: [] } })) }));
  const report = { versions, scene, emptyStorage: true, paths: { home, appData, userData }, requests: [], console: [] };
  const web = http.createServer((request, response) => {
    const file = path.resolve(renderer, '.' + decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname.replace(/\/$/, '/index.html')));
    if (!file.startsWith(path.resolve(renderer) + path.sep)) { response.writeHead(403).end(); return; }
    const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
    try { response.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream'); response.end(fs.readFileSync(file)); }
    catch { response.writeHead(404).end(); }
  });
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve));
  process.env.MOUSECREW_RENDERER_URL = `http://127.0.0.1:${web.address().port}/`;
  const wait = async (read, label, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { const value = await read(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 50)); } throw Error('Timed out: ' + label); };
  const responses = [], requests = new Map();
  let pausedPatch;
  app.on('browser-window-created', (_event, window) => {
    const contents = window.webContents;
    contents.debugger.attach('1.3');
    contents.debugger.on('message', (_source, method, data) => {
      if (method === 'Fetch.requestPaused' && data.request.method !== 'PATCH') void contents.debugger.sendCommand('Fetch.continueRequest', { requestId: data.requestId });
      if (method === 'Fetch.requestPaused' && data.request.method === 'PATCH' && scene === 'full') pausedPatch = data.requestId;
      if (method === 'Fetch.requestPaused' && data.request.method === 'PATCH' && scene === 'failure') void contents.debugger.sendCommand('Fetch.continueRequest', { requestId: data.requestId, postData: Buffer.from(JSON.stringify({ conversationRelay: { enabled: 'invalid' } })).toString('base64') });
      if (method === 'Network.requestWillBeSent' && /\/api\/(workspaces|agent\/relay-[ab]\/chat)/.test(new URL(data.request.url).pathname)) {
        const request = { method: data.request.method, route: new URL(data.request.url).pathname, body: data.request.postData ? JSON.parse(data.request.postData) : null };
        report.requests.push(request); requests.set(data.requestId, request);
      }
      if (method === 'Network.responseReceived' && requests.has(data.requestId)) requests.get(data.requestId).status = data.response.status;
      if (method === 'Network.loadingFinished' && requests.has(data.requestId) && requests.get(data.requestId).method !== 'OPTIONS') {
        const request = requests.get(data.requestId);
        responses.push(contents.debugger.sendCommand('Network.getResponseBody', { requestId: data.requestId }).then(value => { request.response = value.body ? JSON.parse(value.body) : null; }).catch(error => { request.responseError = error.message; }));
      }
      if (method === 'Runtime.consoleAPICalled') report.console.push({ type: data.type, text: data.args.map(arg => arg.value ?? arg.description).join(' ') });
      if (method === 'Runtime.exceptionThrown') report.console.push({ type: 'exception', text: data.exceptionDetails.exception?.description || data.exceptionDetails.text });
      if (method === 'Log.entryAdded') report.console.push({ type: data.entry.level, text: data.entry.text, url: data.entry.url });
    });
    void contents.debugger.sendCommand('Network.enable'); void contents.debugger.sendCommand('Runtime.enable'); void contents.debugger.sendCommand('Log.enable');
  });
  let window;
  const watchdog = setTimeout(() => { console.error('Relay live watchdog'); app.exit(9); }, 90000);
  try {
    require(path.join(backend, 'desktop/main/index.js'));
    await app.whenReady(); assert.equal(app.getPath('userData'), userData);
    window = await wait(() => BrowserWindow.getAllWindows().find(value => value.webContents.getURL() && !value.webContents.isLoading()), 'main window', 30000);
    window.setContentSize(scene.endsWith('narrow') ? 620 : 1100, 850);
    await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    const js = code => window.webContents.executeJavaScript(code, true);
    await wait(async () => {
      const result = await js(`window.mousecrew.listDevices().then(result=>result.value.find(device=>device.id==='local'))`);
      if (result.state === 'backend_down') throw Error('Backend refused startup: ' + result.detail);
      return result.state === 'ready';
    }, 'backend ready', 30000);
    const config = JSON.parse(fs.readFileSync(path.join(userData, 'config.json'), 'utf8'));
    const token = JSON.parse(fs.readFileSync(path.resolve(userData, config.tokenFile), 'utf8')).token;
    const api = async route => { const result = await fetch(`http://127.0.0.1:${config.port}${route}`, { headers: { Authorization: `Bearer ${token}` } }); assert.equal(result.status, 200, route); return result.json(); };
    const workspace = async () => (await api('/api/workspaces')).workspaces.find(row => row.id === 'companion');
    const click = async selector => {
      await wait(() => js(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(node=>node.checkVisibility()&&!node.disabled)`), 'click ' + selector);
      await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(node=>node.checkVisibility()&&!node.disabled).click()`);
    };
    const label = id => js(`document.querySelector('[data-window="${id}"] .companion-window-label')?.textContent`);
    await wait(async () => await label('relay-a') === '当前' && await label('relay-b') === '休眠', 'initial sidebar labels');
    report.before = await workspace(); assert.equal(report.before.activeMain, 'relay-a');
    if (['on', 'off', 'failure', 'on-narrow', 'full'].includes(scene)) {
      await click('[aria-label="设置陪伴工作区"]');
      await wait(() => js('!!document.querySelector(".workspace-conversation-relay")'), 'relay settings');
      await click('#workspace-settings-tab-side');
      const content = 'input[name="workspace-relay-content"][value="messages_and_tools"]';
      if (scene === 'failure' || scene === 'full') await window.webContents.debugger.sendCommand('Fetch.enable', { patterns: [{ urlPattern: '*/api/workspaces/companion', requestStage: 'Request' }] });
      if (scene === 'full') {
        await js('document.querySelector(".workspace-conversation-relay [role=switch]").focus()');
        for (const type of ['keyDown', 'keyUp']) await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await wait(() => js('document.activeElement?.matches(".workspace-conversation-relay input[type=radio]:focus-visible")'), 'radio keyboard focus');
        report.keyboard = await js('({focused:document.hasFocus(),shadow:getComputedStyle(document.activeElement).boxShadow,outline:getComputedStyle(document.activeElement).outlineStyle})');
        assert(report.keyboard.focused && (report.keyboard.shadow !== 'none' || report.keyboard.outline !== 'none'));
        const point = await js('(()=>{const r=document.querySelector(".workspace-conversation-relay [role=switch]").getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()');
        window.webContents.sendInputEvent({ type: 'mouseMove', ...point });
        report.hover = await wait(() => js('document.querySelector(".workspace-conversation-relay [role=switch]").matches(":hover")'), 'switch hover');
        window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
        report.pressed = await wait(() => js('document.querySelector(".workspace-conversation-relay [role=switch]").matches(":active")'), 'switch pressed');
        window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
      }
      if (scene === 'off' || scene === 'failure' || scene === 'full') {
        if (scene !== 'full') await click('.workspace-conversation-relay [role="switch"]');
        if (scene === 'full') {
          await wait(() => pausedPatch, 'held write request');
          report.pending = await js('({busy:document.querySelector(".workspace-conversation-relay").getAttribute("aria-busy"),switchDisabled:document.querySelector(".workspace-conversation-relay [role=switch]").disabled,choicesDisabled:[...document.querySelectorAll(".workspace-conversation-relay input[type=radio]")].every(node=>node.disabled),saveNameDisabled:[...document.querySelectorAll(".workspace-settings-dialog button")].find(node=>node.textContent==="保存名字").disabled})');
          assert.deepEqual(report.pending, { busy: 'true', switchDisabled: true, choicesDisabled: true, saveNameDisabled: true });
          await window.webContents.debugger.sendCommand('Fetch.continueRequest', { requestId: pausedPatch });
          await window.webContents.debugger.sendCommand('Fetch.disable');
        }
        if (scene === 'failure') {
          await wait(() => js('document.querySelector(".workspace-conversation-relay")?.textContent.includes("没保存成功")'), 'inline save failure');
          assert.equal(await js('document.querySelector(".workspace-conversation-relay [role=switch]").getAttribute("aria-checked")'), 'true');
          report.afterFailure = await workspace(); assert.deepEqual(report.afterFailure.conversationRelay, report.before.conversationRelay);
        } else {
          await wait(async () => (await workspace()).conversationRelay.enabled === false, 'disabled authoritative readback');
          await wait(() => js('!document.querySelector("#workspace-relay-content-label")'), 'whole choices hidden');
          if (scene === 'full') {
            await click('.workspace-conversation-relay [role="switch"]');
            await wait(() => js('!!document.querySelector("#workspace-relay-content-label")'), 'choices restored');
            await click(content);
            await wait(async () => (await workspace()).conversationRelay.content === 'messages_and_tools', 'content authoritative readback');
            await wait(() => js('document.querySelector(' + JSON.stringify(content) + ')?.checked'), 'content reply applied');
            report.afterSettings = await workspace();
            await click('[aria-label="关闭工作区设置"]');
          }
        }
      }
      if (scene !== 'full') await js('document.querySelector(".workspace-conversation-relay").scrollIntoView({block:"center"})');
    }
    if (['sleep', 'sleep-narrow', 'sleep-long-narrow', 'full'].includes(scene)) {
      await click('[data-window="relay-b"] .window-select');
      await wait(() => js('document.querySelector(".companion-dormant-notice")?.textContent.includes(' + JSON.stringify('「' + names[0] + '」') + ')'), 'sleep notice names current sidebar window');
      await wait(() => js('document.querySelector(".companion-header-status")?.textContent === "休眠"'), 'sleep header');
      assert.match(await js(`document.querySelector('[data-window="relay-b"] [role=tooltip]').textContent`), /休眠/);
      await window.webContents.debugger.sendCommand('Accessibility.enable');
      const { root } = await window.webContents.debugger.sendCommand('DOM.getDocument');
      report.statusAccessibility = [];
      for (const selector of ['[data-window="relay-b"] .status-dot', '.private-caption .avatar-status-badge .status-dot']) {
        const { nodeId } = await window.webContents.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector });
        assert(nodeId, selector);
        const { node } = await window.webContents.debugger.sendCommand('DOM.describeNode', { nodeId });
        const { nodes } = await window.webContents.debugger.sendCommand('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
        const point = nodes.find(value => value.backendDOMNodeId === node.backendNodeId);
        assert(point, selector);
        report.statusAccessibility.push({ selector, ignored: point.ignored, role: point.role?.value, name: point.name?.value });
        assert.equal(point.ignored, false, selector);
        assert.equal(point.role.value, 'image', selector);
        assert.equal(point.name.value, '休眠', selector);
      }
      if (scene === 'full') {
        await js('const field=document.querySelector("textarea[aria-label=Message]");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,"换到这扇聊一句");field.dispatchEvent(new Event("input",{bubbles:true}));');
        await click('[aria-label="Send message"]');
        await wait(async () => await label('relay-b') === '当前' && await label('relay-a') === '休眠', 'original five-second poll swaps labels', 5000);
        report.afterSend = await workspace(); assert.equal(report.afterSend.activeMain, 'relay-b');
        assert.equal(await js('!!document.querySelector(".companion-dormant-notice")'), false);
        const history = await api('/api/agent/relay-b/history');
        report.history = history.messages; assert.equal(history.messages.filter(message => message.content === '换到这扇聊一句').length, 1);
        assert(!JSON.stringify(history).includes('此窗口已休眠'));
      }
    }
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    report.appearance = await js('(()=>{const selectors=[".workspace-conversation-relay [role=switch]",".handoff-mode-option",".companion-window-label",".companion-header-status",".companion-dormant-notice"];return selectors.flatMap(selector=>[...document.querySelectorAll(selector)].filter(node=>node.checkVisibility()).map(node=>{const style=getComputedStyle(node),rect=node.getBoundingClientRect();return{selector,text:node.textContent,color:style.color,background:style.backgroundColor,font:style.font,width:rect.width,height:rect.height}}))})()');
    report.viewport = await js('({width:innerWidth,height:innerHeight,scrollWidth:document.documentElement.scrollWidth})');
    assert(report.viewport.scrollWidth <= report.viewport.width);
    if (scene !== 'full') fs.writeFileSync(path.join(output, 'app.png'), (await window.webContents.capturePage()).toPNG());
    await Promise.all(responses);
    assert.deepEqual(report.requests.filter(request => request.responseError), []);
    const patches = report.requests.filter(request => request.method === 'PATCH');
    if (scene === 'failure') { assert.equal(patches.length, 1); assert.equal(patches[0].status, 400); }
    if (scene === 'full') {
      assert.deepEqual(patches.map(request => request.body), [{ conversationRelay: { enabled: false } }, { conversationRelay: { enabled: true } }, { conversationRelay: { content: 'messages_and_tools' } }]);
      assert(patches.every(request => request.status === 200 && request.response.workspace.conversationRelay));
      assert.equal(report.requests.filter(request => request.method === 'POST' && request.route.endsWith('/chat')).length, 1);
    }
    assert.deepEqual(report.console.filter(row => ['exception', 'error', 'warning'].includes(row.type) && !(scene === 'failure' && row.url?.endsWith('/api/workspaces/companion') && row.text.includes('400'))), []);
  } catch (error) {
    report.error = error.stack; console.error(error.stack);
    if (window && !window.isDestroyed()) fs.writeFileSync(path.join(output, 'failed.png'), (await window.webContents.capturePage()).toPNG());
  } finally {
    clearTimeout(watchdog); fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); web.close();
    app.on('will-quit', () => { process.exitCode = report.error ? 1 : 0; }); app.quit();
  }
};
