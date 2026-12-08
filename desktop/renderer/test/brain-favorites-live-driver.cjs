const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), assert = require('node:assert/strict');

module.exports = async ({ backend, renderer, output, runtime, versions }) => {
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
  const provider = 'mousecrew-favorite-fixture', models = [{ id: 'favorite-a', name: '现场型号 A' }, { id: 'favorite-b', name: '现场型号 B' }];
  fs.writeFileSync(path.join(piDir, 'auth.json'), JSON.stringify({ [provider]: { type: 'api_key', key: 'fixture-not-a-credential' } }), { mode: 0o600 });
  fs.writeFileSync(path.join(piDir, 'models.json'), JSON.stringify({ providers: { [provider]: { name: '现场服务商', mousecrewManaged: true, baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', models: models.map(model => ({ ...model, contextWindow: 200000, maxTokens: 8192 })) } } }), { mode: 0o600 });
  fs.writeFileSync(path.join(userData, 'agents.json'), JSON.stringify({ workspaces: [{ id: 'favorite-workspace', displayName: '常用模型现场', workDir }], agents: [{ id: 'favorite-live', displayName: '常用模型现场', workspace: 'favorite-workspace', transport: 'local', runner: 'pi', workDir, permissions: 'never', localMcp: false, kimiCu: false, pi: { provider, model: models[0].id, command: [fakePi], extensions: [], args: [] } }] }));
  const report = { versions, emptyStorage: true, paths: { home, appData, userData }, requests: [], console: [] };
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
  app.on('browser-window-created', (_event, window) => {
    const contents = window.webContents;
    contents.debugger.attach('1.3');
    contents.debugger.on('message', (_source, method, data) => {
      if (method === 'Network.requestWillBeSent' && new URL(data.request.url).pathname.includes('brain-favorites')) {
        const request = { method: data.request.method, route: new URL(data.request.url).pathname, body: data.request.postData ? JSON.parse(data.request.postData) : null };
        report.requests.push(request); requests.set(data.requestId, request);
      }
      if (method === 'Network.responseReceived' && requests.has(data.requestId)) requests.get(data.requestId).status = data.response.status;
      if (method === 'Network.loadingFinished' && requests.has(data.requestId) && requests.get(data.requestId).method !== 'OPTIONS') {
        const request = requests.get(data.requestId);
        responses.push(contents.debugger.sendCommand('Network.getResponseBody', { requestId: data.requestId }).then(value => { request.response = value.body ? JSON.parse(value.body) : null; }).catch(error => { request.responseError = error.message; }));
      }
      if (method === 'Runtime.consoleAPICalled') report.console.push({ type: data.type, text: data.args.map(arg => arg.value ?? arg.description).join(' ') });
      if (method === 'Runtime.exceptionThrown') report.console.push({ type: 'error', text: data.exceptionDetails.text });
      if (method === 'Log.entryAdded') report.console.push({ type: data.entry.level, text: data.entry.text });
    });
    void contents.debugger.sendCommand('Network.enable'); void contents.debugger.sendCommand('Runtime.enable'); void contents.debugger.sendCommand('Log.enable');
  });
  const watchdog = setTimeout(() => { console.error('Favorite live watchdog'); app.exit(9); }, 100000);
  try {
    require(path.join(backend, 'desktop/main/index.js'));
    await app.whenReady(); assert.equal(app.getPath('userData'), userData);
    const window = await wait(() => BrowserWindow.getAllWindows().find(value => value.webContents.getURL() && !value.webContents.isLoading()), 'main window', 30000);
    window.setContentSize(1100, 800);
    const js = code => window.webContents.executeJavaScript(code, true);
    await wait(async () => {
      report.backend = await js(`window.mousecrew.listDevices().then(result=>{const local=result.value.find(device=>device.id==='local');return {state:local.state,detail:local.detail};})`);
      if (report.backend.state === 'backend_down') throw Error('Backend refused startup: ' + report.backend.detail);
      return report.backend.state === 'ready';
    }, 'backend ready', 30000);
    const config = JSON.parse(fs.readFileSync(path.join(userData, 'config.json'), 'utf8'));
    const token = JSON.parse(fs.readFileSync(path.resolve(userData, config.tokenFile), 'utf8')).token;
    const api = async route => { const result = await fetch(`http://127.0.0.1:${config.port}${route}`, { headers: { Authorization: `Bearer ${token}` } }); assert.equal(result.status, 200, route); return result.json(); };
    const click = async (selector, text) => {
      const code = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(node=>node.checkVisibility()&&!node.disabled&&${text ? `node.textContent.trim()===${JSON.stringify(text)}` : 'true'})`;
      await wait(() => js(`!!(${code})`), 'click ' + selector + ' ' + (text || '')); await js(`(${code}).click()`);
    };
    await click('.window-select', '常用模型现场');
    await click('[aria-label="选择模型"]');
    await click('.brain-favorites button', '添加常用模型');
    const candidates = (await api('/api/brain-favorites')).candidates.find(row => row.provider === provider);
    assert.equal(candidates.models.length, 2);
    for (const candidate of candidates.models) {
      const label = `${candidates.name} · ${candidate.name}`;
      await click('.favorite-candidates button', label);
      await wait(() => js(`[...document.querySelectorAll('.favorite-candidates button')].some(node=>node.textContent.trim()===${JSON.stringify(label + '已添加')})`), 'favorite add receipt');
    }
    report.added = (await api('/api/brain-favorites')).favorites;
    assert.equal(report.added.length, 2);
    const target = report.added.find(row => row.brain.model === models[1].id);
    await click('.favorite-row .choice-option', target.label);
    await wait(() => js('!document.querySelector(".brain-favorites")'), 'switch receipt closes panel');
    report.seat = await api('/api/agents/favorite-live/seat'); assert.equal(report.seat.pi.model, target.brain.model);
    await wait(() => js(`document.querySelector('[aria-label="选择模型"]')?.textContent.includes(${JSON.stringify(target.brain.model)})`), 'seat event refreshes composer');
    await wait(() => js(`document.activeElement?.matches('[data-choice=model]')`), 'switch returns focus after unlocking'); report.switchedFocusReturned = true;
    await click('[aria-label="选择模型"]');
    await click('.favorite-remove[aria-label=' + JSON.stringify('删除常用模型 ' + report.added[0].label) + ']');
    await wait(async () => (await api('/api/brain-favorites')).favorites.length === 1, 'favorite removal authoritative readback');
    report.remaining = (await api('/api/brain-favorites')).favorites; assert.deepEqual(report.remaining[0].brain, target.brain);
    fs.writeFileSync(path.join(output, 'real-app.png'), (await window.webContents.capturePage()).toPNG());
    await Promise.all(responses);
    assert.deepEqual(report.requests.filter(request => request.responseError), []);
    const switched = report.requests.find(request => request.route.endsWith('/brain-favorites/switch') && request.method === 'POST');
    assert.deepEqual(switched.body, { brain: target.brain }); assert.equal(switched.status, 200); assert(switched.response);
    assert.deepEqual(report.console.filter(row => ['error', 'warning'].includes(row.type)), []);
  } catch (error) { report.error = error.stack; console.error(error.stack); }
  finally { clearTimeout(watchdog); fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); web.close(); app.on('will-quit', () => { process.exitCode = report.error ? 1 : 0; }); app.quit(); }
};
