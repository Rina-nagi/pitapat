const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), assert = require('node:assert/strict');

const fakeClaude = `#!/usr/bin/env node
const args = process.argv.slice(2), say = row => process.stdout.write(JSON.stringify(row) + '\\n');
if (args.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, subscriptionType: 'max' })); process.exit(0); }
const at = ['--session-id', '--resume'].map(option => args.indexOf(option)).find(index => index >= 0), session = at === undefined ? 'live-session' : args[at + 1];
say({ type: 'system', subtype: 'init', session_id: session });
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  for (let end = buffer.indexOf('\\n'); end >= 0; end = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row.type === 'user') say({ type: 'result', subtype: 'success', result: '现场回复', session_id: session });
  }
});
`;

module.exports = async ({ backend, renderer, output, runtime, versions, scene }) => {
  const home = path.join(runtime, 'home'), appData = path.join(home, 'app-data'), userData = path.join(appData, 'mousecrew-desktop');
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 }); assert.deepEqual(fs.readdirSync(userData), []);
  app.setPath('home', home); app.setPath('appData', appData);
  assert.equal(process.env.HOME, home); assert.equal(process.env.CFFIXED_USER_HOME, home);
  const bin = path.join(home, 'bin'), workDir = path.join(home, 'workspace'), piDir = path.join(userData, 'pi-agent'), hold = path.join(home, 'hold-a');
  for (const directory of [bin, workDir, piDir]) fs.mkdirSync(directory, { mode: 0o700 });
  for (const name of ['kiro-cli', 'codex', 'tailscale']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), fakeClaude, { mode: 0o755 });
  const fakePi = path.join(bin, 'pi'), need = file => JSON.stringify(path.join(backend, file));
  fs.writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require('node:fs'), crypto = require('node:crypto');
const { createFakeProcess, piRpc } = require(${need('test/fixtures/pi-fixture.js')});
const toPiSession = require(${need('kit/import/toPiSession.js')}), findPiSessionFile = require(${need('src/lib/pi-session-file.js')});
const args = process.argv.slice(2), option = name => args.includes(name) ? args[args.indexOf(name) + 1] : null;
const resumed = option('--session') && findPiSessionFile(fs, option('--session-dir'), option('--session'));
const session = resumed ? { sessionId: option('--session'), path: resumed }
  : toPiSession([], { sessionDir: option('--session-dir'), cwd: process.cwd(), provider: option('--provider'), model: option('--model') });
const append = message => {
  const rows = fs.readFileSync(session.path, 'utf8').trim().split('\\n').map(line => JSON.parse(line));
  const at = Date.now(), id = crypto.randomBytes(4).toString('hex');
  fs.appendFileSync(session.path, JSON.stringify({ type: 'message', id, parentId: rows.length > 1 ? rows.at(-1).id : null,
    timestamp: new Date(at).toISOString(), message: { ...message, timestamp: at } }) + '\\n');
};
const proc = createFakeProcess({ input: 'json' });
proc.stdout.pipe(process.stdout); process.stdin.pipe(proc.stdin);
const answer = () => {
  append({ role: 'assistant', content: [{ type: 'text', text: '现场回复' }], provider: option('--provider'), model: option('--model'), stopReason: 'stop' });
  proc.say(piRpc.messageEnd('现场回复')); proc.say(piRpc.agentSettled());
};
proc.on('stdin-message', msg => {
  if (msg.type === 'get_state') proc.say({ ...piRpc.getState({ sessionId: session.sessionId, sessionFile: session.path }), id: msg.id });
  else if (msg.type === 'prompt') {
    proc.say({ type: 'response', command: 'prompt', success: true, id: msg.id });
    append({ role: 'user', content: msg.message });
    if (!String(msg.message).includes('慢慢')) answer();
    else { const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(hold)})) { clearInterval(wait); answer(); } }, 100); }
  } else proc.say({ type: 'response', command: msg.type, success: true, id: msg.id, data: {} });
});
`, { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + process.env.PATH;
  const provider = 'mousecrew-relay-fixture', models = ['sample-a', 'sample-b'], names = ['样鼠 A', `样鼠 B ${'名字很长的一扇窗口'.repeat(6)} Supercalifragilisticexpialidocious`];
  const relay = { enabled: scene !== 'relay-off', content: scene === 'messages_and_tools' ? 'messages_and_tools' : 'messages' };
  fs.writeFileSync(path.join(piDir, 'auth.json'), JSON.stringify({ [provider]: { type: 'api_key', key: 'fixture-not-a-credential' } }), { mode: 0o600 });
  fs.writeFileSync(path.join(piDir, 'models.json'), JSON.stringify({ providers: { [provider]: { name: '现场模型', mousecrewManaged: true, baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', models: models.map(id => ({ id, name: id, contextWindow: 200000, maxTokens: 8192 })) } } }), { mode: 0o600 });
  fs.writeFileSync(path.join(userData, 'agents.json'), JSON.stringify({ workspaces: [{ id: 'companion', displayName: '陪伴', mouseName: '样鼠', workDir, conversationRelay: relay }], agents: models.map((model, index) => ({ id: `relay-${index ? 'b' : 'a'}`, displayName: names[index], workspace: 'companion', transport: 'local', runner: 'pi', workDir, permissions: 'never', localMcp: false, kimiCu: false, pi: { provider, model, command: [fakePi], extensions: [], args: [] } })) }));
  const report = { versions, scene, relay, emptyStorage: true, paths: { home, appData, userData }, console: [] };
  const web = http.createServer((request, response) => {
    const file = path.resolve(renderer, '.' + decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname.replace(/\/$/, '/index.html')));
    if (!file.startsWith(path.resolve(renderer) + path.sep)) { response.writeHead(403).end(); return; }
    const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
    try { response.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream'); response.end(fs.readFileSync(file)); }
    catch { response.writeHead(404).end(); }
  });
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve));
  process.env.MOUSECREW_RENDERER_URL = `http://127.0.0.1:${web.address().port}/`;
  const wait = async (read, label, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { const value = await read(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 50)); } throw Error('Timed out: ' + label); };
  app.on('browser-window-created', (_event, window) => {
    const contents = window.webContents;
    contents.debugger.attach('1.3');
    contents.debugger.on('message', (_source, method, data) => {
      if (method === 'Runtime.consoleAPICalled') report.console.push({ type: data.type, text: data.args.map(arg => arg.value ?? arg.description).join(' ') });
      if (method === 'Runtime.exceptionThrown') report.console.push({ type: 'exception', text: data.exceptionDetails.exception?.description || data.exceptionDetails.text });
      if (method === 'Log.entryAdded') report.console.push({ type: data.entry.level, text: data.entry.text, url: data.entry.url });
    });
    void contents.debugger.sendCommand('Runtime.enable'); void contents.debugger.sendCommand('Log.enable');
  });
  let window;
  const watchdog = setTimeout(() => { console.error('Model switch live watchdog'); app.exit(9); }, 140000);
  try {
    require(path.join(backend, 'desktop/main/index.js'));
    await app.whenReady(); assert.equal(app.getPath('userData'), userData);
    window = await wait(() => BrowserWindow.getAllWindows().find(value => value.webContents.getURL() && !value.webContents.isLoading()), 'main window', 30000);
    window.setContentSize(1100, 850);
    const js = code => window.webContents.executeJavaScript(code, true);
    const shot = async name => { await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))'); fs.writeFileSync(path.join(output, name), (await window.webContents.capturePage()).toPNG()); };
    const narrow = async name => {
      const [width, height] = window.getSize(), [least] = window.getMinimumSize();
      window.setSize(least, height); await shot(name);
      const fits = await js('document.documentElement.scrollWidth<=innerWidth');
      window.setSize(width, height); assert(fits, name + ' scrolls sideways');
    };
    await wait(async () => {
      const result = await js(`window.mousecrew.listDevices().then(result=>result.value.find(device=>device.id==='local'))`);
      if (result.state === 'backend_down') throw Error('Backend refused startup: ' + result.detail);
      return result.state === 'ready';
    }, 'backend ready', 30000);
    const config = JSON.parse(fs.readFileSync(path.join(userData, 'config.json'), 'utf8'));
    const token = JSON.parse(fs.readFileSync(path.resolve(userData, config.tokenFile), 'utf8')).token;
    const api = async (route, body) => {
      const result = await fetch(`http://127.0.0.1:${config.port}${route}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const value = await result.json(); assert.equal(result.status, 200, route + ' ' + JSON.stringify(value)); return value;
    };
    const visible = selector => `[...document.querySelectorAll(${JSON.stringify(selector)})].find(node=>node.checkVisibility()&&!node.disabled)`;
    const click = async (selector, contains = '') => {
      const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(node=>node.checkVisibility()&&!node.disabled&&node.textContent.includes(${JSON.stringify(contains)}))`;
      await wait(() => js(`!!${find}`), 'click ' + selector + ' ' + contains);
      await js(`${find}.click()`);
    };
    const label = id => js(`document.querySelector('[data-window="${id}"] .companion-window-label')?.textContent`);
    const select = id => click(`[data-window="${id}"] .window-select`);
    const send = async text => {
      await wait(() => js(`!!${visible('textarea[aria-label=Message]')}`), 'message field');
      await js(`{const field=document.querySelector("textarea[aria-label=Message]");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,${JSON.stringify(text)});field.dispatchEvent(new Event("input",{bubbles:true}));}`);
      await click('[aria-label="Send message"]');
    };
    const flows = () => js('[...document.querySelectorAll(".flow-text")].map(node=>node.textContent)');
    const history = async id => (await api(`/api/agent/${id}/history`)).messages;
    await wait(async () => await label('relay-a') === '当前' && await label('relay-b') === '休眠', 'initial sidebar labels');
    if (scene === 'relaying') {
      fs.writeFileSync(hold, '');
      await select('relay-a'); await send('慢慢说一句');
      await wait(async () => (await history('relay-a')).some(row => row.content === '慢慢说一句'), 'A holds a running turn');
      await select('relay-b'); await send('换到这扇聊一句');
      await wait(async () => await label('relay-a') === '正在接力' && await label('relay-b') === '正在唤醒', 'both mains show the relay');
      const notice = `正在将对话从「${names[0]}」接力到「${names[1]}」…`;
      await wait(() => js(`document.querySelector(".companion-dormant-notice")?.textContent===${JSON.stringify(notice)}`), 'relay notice in B');
      report.waking = await js('({placeholder:document.querySelector("textarea[aria-label=Message]").placeholder,sendDisabled:document.querySelector("[aria-label=\\"Send message\\"]").disabled,herLine:document.querySelector(".conversation-surface").innerText.includes("换到这扇聊一句")})');
      assert.deepEqual(report.waking, { placeholder: '正在接续…', sendDisabled: true, herLine: true });
      await shot('s4-waking.png'); await narrow('s4-waking-narrow.png');
      await select('relay-a');
      await wait(() => js(`document.querySelector(".companion-dormant-notice")?.textContent===${JSON.stringify(notice)}`), 'relay notice in A');
      await shot('s4-from.png');
      fs.rmSync(hold);
      await wait(async () => await label('relay-b') === '当前' && await label('relay-a') === '休眠', 'labels swap after the relay ends');
      await select('relay-b');
      await wait(() => js('document.querySelector("textarea[aria-label=Message]")?.placeholder!=="正在接续…"'), 'input restored');
      await wait(async () => (await history('relay-b')).filter(row => row.content === '换到这扇聊一句').length === 1, 'her line lands once in B');
      report.flowsB = await flows();
      await shot('s5-done.png');
    } else {
      await api('/api/brain-favorites', { brain: { runner: 'claude', provider: 'claude', model: 'sonnet' } });
      await select('relay-a'); await send('先聊一句');
      await wait(async () => (await history('relay-a')).some(row => row.role === 'assistant' && row.content === '现场回复'), 'A answered');
      await click('[aria-label="选择模型"]');
      await click('.brain-favorites .choice-option', 'sonnet');
      if (scene === 'relay-off') {
        await wait(() => js('document.querySelector(".brain-favorites")?.textContent.includes("这段对话怎么接")'), 'carry question');
        report.choices = await js('[...document.querySelectorAll(".brain-favorites input[type=radio]")].map(node=>node.value)');
        assert(report.choices.length >= 2, JSON.stringify(report.choices));
        await shot('relay-off-question.png');
      } else {
        const expected = `已切换至sonnet，已携带此前的${scene === 'messages' ? '对话消息' : '对话消息和工具记录'}。`;
        await wait(async () => (await flows()).some(text => text.startsWith(expected)), 'switched line');
        assert.equal(await js('document.body.innerText.includes("这段对话怎么接")'), false);
        report.flowsA = await flows();
        report.modelLabel = await wait(async () => { const text = await js('document.querySelector(\'[aria-label="选择模型"]\')?.textContent'); return text?.includes('sonnet') && text; }, 'composer shows the new model');
        await shot('switched.png'); await narrow('switched-narrow.png');
        await click('.flow-event .flow-text button', '更改');
        await wait(() => js('!!document.querySelector(".workspace-conversation-relay")?.checkVisibility()'), 'relay settings open');
        report.settingsTab = await js('document.querySelector("#workspace-settings-tab-side")?.getAttribute("aria-selected")');
        assert.equal(report.settingsTab, 'true');
        await shot('settings.png');
      }
    }
    report.viewport = await js('({width:innerWidth,height:innerHeight,scrollWidth:document.documentElement.scrollWidth})');
    assert(report.viewport.scrollWidth <= report.viewport.width);
    assert.deepEqual(report.console.filter(row => ['exception', 'error'].includes(row.type)), []);
  } catch (error) {
    report.error = error.stack; console.error(error.stack);
    if (window && !window.isDestroyed()) fs.writeFileSync(path.join(output, 'failed.png'), (await window.webContents.capturePage()).toPNG());
  } finally {
    if (fs.existsSync(hold)) fs.rmSync(hold);
    clearTimeout(watchdog); fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); web.close();
    app.on('will-quit', () => { process.exitCode = report.error ? 1 : 0; }); app.quit();
  }
};
