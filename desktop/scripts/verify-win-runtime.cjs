const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const identity = require('../main/AppIdentity');
const { packageFakeModel, packageNonce, packageReply, recallExit } = require('./package-fake-model.cjs');
const checks = require('./package-runtime-checks.cjs');
const WinPackageApp = require('./win-package-app.cjs');
const { version: repositoryVersion } = require('../../package.json');

const providerId = 'package-check';
const systemRoot = process.env.SystemRoot || 'C:\\Windows';

function acl(root) {
  const sid = execFileSync(path.join(systemRoot, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', timeout: 30_000 })
    .trim().match(/"(S-1-[\d-]+)"/)?.[1];
  assert.ok(sid, 'Could not read the current user SID.');
  execFileSync(path.join(systemRoot, 'System32', 'icacls.exe'), [root,
    '/grant', `*${sid}:(OI)(CI)F`, '*S-1-5-32-545:(OI)(CI)RX', '*S-1-15-2-1:(OI)(CI)RX', '*S-1-15-2-2:(OI)(CI)RX'], { encoding: 'utf8', timeout: 60_000 });
}

function prepareHome(home, baseUrl) {
  for (const directory of [home, path.join(home, 'temp'), path.join(home, 'fake-bin')]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.copyFileSync(path.join(systemRoot, 'System32', 'where.exe'), path.join(home, 'fake-bin', 'claude.exe'));
  fs.writeFileSync(path.join(home, 'fake-bin', 'claude.cmd'), '@echo off\r\necho NO_REAL_CLAUDE_IN_PACKAGE_CHECK 1>&2\r\nexit /b 97\r\n', { flag: 'wx' });
  // A real user profile hands the App's data directory exactly three inherited ACEs: the owner,
  // SYSTEM and Administrators. Roaming is built the same shape so the private-file gate sees what
  // it sees on a clean real machine, with inheritance still on and nothing else added below it.
  const roaming = path.join(home, 'AppData', 'Roaming');
  fs.mkdirSync(roaming, { recursive: true, mode: 0o700 });
  const sid = execFileSync(path.join(systemRoot, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', timeout: 30_000 })
    .trim().match(/"(S-1-[\d-]+)"/)[1];
  execFileSync(path.join(systemRoot, 'System32', 'icacls.exe'), [roaming,
    '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { encoding: 'utf8', timeout: 60_000 });
  const authDir = path.join(roaming, identity.internalName, 'pi-agent');
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(authDir, 'models.json'), JSON.stringify({ providers: {
    [providerId]: { name: 'Local package verification', baseUrl, api: 'openai-completions',
      models: [{ id: 'package-probe', name: 'Package probe', reasoning: false, input: ['text'], contextWindow: 200000,
        maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] },
  } }), { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(path.join(authDir, 'auth.json'), JSON.stringify({ [providerId]: { type: 'api_key', key: 'package-check-not-a-real-key' } }), { flag: 'wx', mode: 0o600 });
}

async function factoryWindow(app, workspace, name) {
  const roster = JSON.parse(fs.readFileSync(path.join(app.data, 'agents.json'), 'utf8'));
  assert.deepEqual(roster.workspaces.map(item => item.id).sort(), ['companion']);
  const seat = roster.workspaces.find(item => item.id === workspace);
  assert.ok(fs.existsSync(path.join(seat.workDir, '.mousecrew/factory-seeded.json')), 'The App must seed the factory workspace itself.');
  assert.ok(fs.realpathSync(seat.workDir).toLowerCase().startsWith(`${app.home.toLowerCase()}${path.sep}`));
  const listed = await app.api('GET', '/api/main-agent/brains');
  const provider = listed.providers.find(item => item.id === providerId);
  assert.ok(provider, 'The bundled Pi custom model is not available.');
  assert.equal(provider.loggedIn, true);
  assert.ok(provider.models.some(item => item.id === 'package-probe'));
  const brain = { runner: 'pi', provider: provider.id, model: 'package-probe', permissions: 'ask' };
  const stored = await app.api('PUT', `/api/main-agent/workspaces/${workspace}/brain`, { brain });
  assert.deepEqual(stored.brain, brain);
  const opened = await app.api('POST', '/api/main-agent/main-windows', { workspace, displayName: name });
  assert.equal(opened.runner, 'pi');
  assert.equal(opened.provider, brain.provider);
  assert.equal(opened.model, brain.model);
  const current = JSON.parse(fs.readFileSync(path.join(app.data, 'agents.json'), 'utf8'));
  const window = current.agents.find(item => item.id === opened.window);
  assert.equal(fs.realpathSync(window.pi.command[0]).toLowerCase(), app.executable.toLowerCase());
  const resources = path.join(app.installRoot, 'resources');
  const electronRoot = fs.existsSync(path.join(resources, 'app')) ? path.join(resources, 'app') : path.join(resources, 'app.asar');
  const desktop = path.join(electronRoot, 'desktop');
  // 打 asar 以后 pi 的路径字符串落在 app.asar 里，这个脚本是普通 Node 跑在外面、读不进去也 realpath 不了，比字符串。
  assert.ok(path.resolve(window.pi.command[1]).toLowerCase().startsWith(`${path.join(desktop, 'node_modules').toLowerCase()}${path.sep}`));
  assert.equal(fs.realpathSync(window.pi.env.PI_CODING_AGENT_DIR).toLowerCase(), fs.realpathSync(path.join(app.data, 'pi-agent')).toLowerCase());
  assert.equal(window.pi.env.ELECTRON_RUN_AS_NODE, '1');
  app.save('default-brain-window.json', { workspace, window: opened.window, brain, command: window.pi.command, authDir: window.pi.env.PI_CODING_AGENT_DIR });
  return { id: opened.window, workDir: seat.workDir };
}

async function selectWindow(app, id) {
  const selector = `[data-window="${id}"]`;
  await WinPackageApp.until(() => app.renderer.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), 'factory window appears in the real sidebar', 30_000);
  await app.renderer.evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
  await WinPackageApp.until(() => app.renderer.evaluate(`document.querySelector(${JSON.stringify(selector)}).classList.contains('selected')`), 'factory window is selected', 20_000);
}

async function approveRecall(app, nonce, answered) {
  const pending = await app.renderer.evaluate(`(() => {
    const card = document.querySelector('[data-approval-pending]');
    const button = card && [...card.querySelectorAll('.approval-actions button')].find(node => node.textContent === '允许' && !node.disabled);
    return button && { id: card.dataset.approval, request: JSON.parse(card.querySelector('pre').textContent) };
  })()`);
  if (!pending || answered.has(pending.id)) return;
  assert.equal(pending.request.tool, 'bash');
  const input = JSON.parse(pending.request.input);
  assert.ok(input.command.includes(nonce), 'Do not approve an unrelated command.');
  answered.add(pending.id);
  await app.renderer.evaluate(`(() => { const card = document.querySelector('[data-approval="' + ${JSON.stringify(pending.id)} + '"]');
    [...card.querySelectorAll('.approval-actions button')].find(node => node.textContent === '允许').click(); return true; })()`);
}

async function chat(app, window, requests) {
  const nonce = packageNonce('PACKAGE');
  const file = path.join(window.workDir, 'package-proof.md');
  fs.writeFileSync(file, `# Package proof\n\n${nonce}\n`, { flag: 'wx', mode: 0o600 });
  await selectWindow(app, window.id);
  const answered = new Set();
  await app.api('POST', `/api/agent/${window.id}/chat`, { message: `Package verification, reply once: ${nonce}` });
  const history = await WinPackageApp.until(async () => {
    app.assertAlive();
    await approveRecall(app, nonce, answered);
    const result = await app.api('GET', `/api/agent/${window.id}/history`);
    return result.messages.some(item => item.role === 'assistant' && item.content.includes(packageReply(nonce))) && result;
  }, 'bundled Pi replies with the current nonce', 180_000);
  const output = requests.find(item => item.nonce === nonce && typeof item.toolResult === 'string');
  assert.ok(output, 'The real Pi must send its actual bash result back to the local model.');
  assert.ok(output.toolResult.includes(`${recallExit}=0`));
  assert.ok(output.toolResult.includes(nonce));
  assert.match(output.toolResult, /bin[\\/]mousecrew-recall/);
  app.save('chat.json', { window: window.id, nonce, history, approvals: [...answered], decision: 'allow-once' });
  return nonce;
}

async function screenshot(app, name) {
  const image = await app.renderer.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(path.join(app.evidence, `${name}.png`), Buffer.from(image.data, 'base64'), { flag: 'wx', mode: 0o600 });
}

async function terminal(app) {
  await app.renderer.evaluate(`(() => { window.__packageTerminal = { output: '', id: null }; window.mousecrew.onTerminalEvent(event => {
    if (event.type === 'data') { window.__packageTerminal.output += event.data; window.__packageTerminal.id = event.id; }
  }); document.querySelector('[aria-label="连接菜单"]').click(); return true; })()`);
  await WinPackageApp.until(() => app.renderer.evaluate(`Boolean(document.querySelector('[data-connection-device="local"] .connection-device-name'))`), 'own local device menu', 20_000);
  await app.renderer.evaluate(`document.querySelector('[data-connection-device="local"] .connection-device-name').click(); true`);
  await WinPackageApp.until(() => app.renderer.evaluate(`Boolean([...document.querySelectorAll('.device-backend-actions button')].find(node => node.textContent === '终端' && !node.disabled))`), 'existing device terminal action', 30_000);
  await app.renderer.evaluate(`[...document.querySelectorAll('.device-backend-actions button')].find(node => node.textContent === '终端').click(); true`);
  const id = await WinPackageApp.until(() => app.renderer.evaluate('window.__packageTerminal.id'), 'real pty terminal starts', 30_000);
  const nonce = `PACKAGECHECK_TERMINAL_${Date.now()}`;
  const command = `Write-Output "PACKAGECHECK_TERMINAL_HOME=$env:USERPROFILE"; Write-Output "${nonce}"`;
  await app.renderer.evaluate(`window.mousecrew.writeTerminal(${JSON.stringify(id)}, ${JSON.stringify(`${command}\r`)})`);
  const output = await WinPackageApp.until(() => app.renderer.evaluate('window.__packageTerminal.output').then(value => {
    const plain = value.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
    if (!plain.includes(nonce)) return null;
    const home = plain.match(/PACKAGECHECK_TERMINAL_HOME=([A-Za-z]:\\[^\r\n\x1b"']+)/);
    if (!home) return null;
    assert.equal(fs.realpathSync(home[1].trim()).toLowerCase(), app.home.toLowerCase());
    return value;
  }), 'real terminal returns this run nonce and the fake profile', 90_000);
  await WinPackageApp.until(() => app.renderer.evaluate('Boolean(document.querySelector(".xterm-screen"))'), 'real xterm screen mounts', 20_000);
  app.save('terminal.json', { id, nonce, command, output });
  await screenshot(app, 'terminal');
  await app.renderer.evaluate('document.querySelector(".terminal-close").click(); true');
  await WinPackageApp.until(() => app.renderer.evaluate('!document.querySelector(".xterm-screen")'), 'own terminal closes through the product', 20_000);
}

async function verifyWinRuntime({ executable, evidence, installRoot }) {
  if (process.platform !== 'win32') throw new Error('Run the Windows runtime verification on Windows.');
  const root = path.resolve(evidence);
  if (fs.existsSync(root)) throw new Error('Pass a fresh evidence directory.');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  acl(root);
  const realProfile = path.join(process.env.APPDATA, identity.internalName);
  const realProfileExisted = fs.existsSync(realProfile);
  let app = null, model = null, result = null, failure = null;
  try {
    const modelRoot = path.join(root, 'model');
    fs.mkdirSync(modelRoot, { recursive: true, mode: 0o700 });
    model = await packageFakeModel(modelRoot);
    const home = path.join(root, 'home');
    prepareHome(home, model.baseUrl);
    acl(home);
    app = new WinPackageApp({ executable, home, evidence: path.join(root, 'app'), packageRoot: root });
    app.installRoot = fs.realpathSync(installRoot);
    assert.ok(app.executable.toLowerCase().startsWith(`${app.installRoot.toLowerCase()}${path.sep}`), 'The App was not started from the installed directory.');
    const info = await app.start();
    assert.equal(info.version, repositoryVersion);
    assert.equal(app.health.version, repositoryVersion);
    assert.equal(fs.realpathSync(info.userData).toLowerCase(), path.join(app.home, 'AppData', 'Roaming', identity.internalName).toLowerCase());
    assert.ok(!(!realProfileExisted && fs.existsSync(realProfile)), 'The fake run created the real profile directory.');
    await checks.mobilePage(app);
    const window = await factoryWindow(app, 'companion', 'Package check');
    const nonce = await chat(app, window, model.requests);
    await screenshot(app, 'window');
    await terminal(app);
    result = { userData: info.userData, health: app.health, window: window.id, nonce,
      installedFrom: app.executable, terminal: true, fakeModelReply: true, screenshot: 'window.png' };
  } catch (error) {
    failure = error;
  } finally {
    try { if (app) await app.stop(); } catch (error) { failure = failure ? new AggregateError([failure, error], 'Runtime and cleanup failed.') : error; }
    try { if (model) await model.close(); } catch (error) { failure = failure ? new AggregateError([failure, error], 'Runtime and model cleanup failed.') : error; }
  }
  if (failure) throw failure;
  const realProfileUntouched = realProfileExisted || !fs.existsSync(realProfile);
  assert.ok(realProfileUntouched, 'The fake run created the real profile directory.');
  fs.writeFileSync(path.join(root, 'result.json'), `${JSON.stringify({ ...result, realProfileUntouched, processesRemaining: 0 }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`WIN_RUNTIME_PASS version=${repositoryVersion} packaged=true data_dir_in_fake_profile=true bundled_pi=true fake_model=true screenshot=true terminal=true processes_remaining=0`);
  return result;
}

module.exports = verifyWinRuntime;

if (require.main === module) {
  const [executable, evidence, installRoot] = process.argv.slice(2);
  verifyWinRuntime({ executable, evidence, installRoot }).catch(error => {
    const seen = new Set();
    function report(item, depth) {
      if (!item || seen.has(item)) return;
      seen.add(item);
      console.error(`${'  '.repeat(depth)}${item.stack || item}`);
      for (const nested of item.errors || []) report(nested, depth + 1);
    }
    report(error, 0);
    process.exitCode = 1;
  });
}