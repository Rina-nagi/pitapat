const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { packageNonce, packageReply, recallExit } = require('./package-fake-model.cjs');
const PackageApp = require('./package-app.cjs');
const rendererChecks = require('./package-renderer-checks.cjs');
const providerId = 'package-check';

function prepareHome(home, baseUrl) {
  for (const directory of [home, path.join(home, 'tmp'), path.join(home, 'fake-bin')]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, 'fake-bin/claude'), '#!/bin/sh\necho NO_REAL_CLAUDE_IN_PACKAGE_CHECK >&2\nexit 97\n', { flag: 'wx', mode: 0o755 });
  const authDir = path.join(home, 'Library/Application Support', require('../main/AppIdentity').internalName, 'pi-agent');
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
  assert.ok(fs.realpathSync(seat.workDir).startsWith(`${app.home}${path.sep}`));
  // 外部进程只能读真路径，出厂 skill 的源须在 app.asar.unpacked/kit/seat/skills。
  const seatSkills = path.join(seat.workDir, '.agents', 'skills');
  assert.ok(fs.readdirSync(seatSkills).some(name => fs.existsSync(path.join(seatSkills, name, 'SKILL.md'))),
    'The factory seat must copy skills out of the package.');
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
  // 隔离起的 App 会把假家 mcp-cache 里的 kimi-cu 接上本机 /Applications/KimiCU.app，
  // 那个进程的命令行不带我们自己的路径、收场按守卫拒收。第一轮之前先关掉并读回。
  const kimiCu = await app.api('PATCH', `/api/agents/${encodeURIComponent(opened.window)}/settings`, { kimiCu: false });
  assert.equal(kimiCu.kimiCu, false, 'The isolated App must keep KimiCu off.');
  const storedAgain = JSON.parse(fs.readFileSync(path.join(app.data, 'agents.json'), 'utf8'));
  assert.equal(storedAgain.agents.find(item => item.id === opened.window).kimiCu, false, 'agents.json must keep KimiCu off for this window.');
  assert.equal(fs.realpathSync(window.pi.command[0]), app.executable);
  const appPath = await app.main.evaluate('process.getBuiltinModule("module").createRequire(process.execPath)("electron").app.getAppPath()');
  const desktop = appPath.endsWith(`${path.sep}desktop`) ? appPath : path.join(appPath, 'desktop');
  // 打 asar 以后这两个字符串都在包里，这份脚本是普通 Node 跑在外面、realpath 不进去，比字符串。
  assert.ok(path.resolve(window.pi.command[1]).startsWith(`${path.join(desktop, 'node_modules')}${path.sep}`));
  assert.equal(fs.realpathSync(window.pi.env.PI_CODING_AGENT_DIR), fs.realpathSync(path.join(app.data, 'pi-agent')));
  assert.equal(window.pi.env.ELECTRON_RUN_AS_NODE, '1');
  app.save('default-brain-window.json', { workspace, window: opened.window, brain, command: window.pi.command, authDir: window.pi.env.PI_CODING_AGENT_DIR });
  return { id: opened.window, workDir: seat.workDir };
}

async function chat(app, window, phase) {
  const nonce = packageNonce(phase);
  const file = path.join(window.workDir, 'package-proof.md');
  fs.writeFileSync(file, `# Package proof\n\n${nonce}\n\n| Runtime | Result |\n|---|---|\n| Bundled Pi | Local reply |\n\n\`\`\`mermaid\nflowchart LR\n  A[Factory workspace] --> B[Bundled Pi]\n  B --> C[Recall ready]\n\`\`\`\n`, { mode: 0o600 });
  await rendererChecks.selectWindow(app, window.id);
  const answered = new Set();
  await app.api('POST', `/api/agent/${window.id}/chat`, { message: `Package verification, reply once: ${nonce}` });
  const history = await PackageApp.until(async () => {
    app.assertAlive();
    await rendererChecks.approveRecall(app, nonce, answered);
    const result = await app.api('GET', `/api/agent/${window.id}/history`);
    return result.messages.some(item => item.role === 'assistant' && item.content.includes(packageReply(nonce))) && result;
  }, `${phase} bundled Pi replies with the current nonce`, 90_000);
  app.checkpoint();
  app.save(`${phase.toLowerCase()}-chat.json`, { window: window.id, nonce, history, approvals: [...answered], decision: 'allow-once' });
  return nonce;
}

async function recall(app, window, nonce, requests) {
  const output = requests.find(item => item.nonce === nonce && typeof item.toolResult === 'string');
  assert.ok(output, 'The real Pi must send its actual bash result back to the local model.');
  assert.ok(output.toolResult.includes(`${recallExit}=0`));
  assert.ok(output.toolResult.includes(nonce));
  const appPath = await app.main.evaluate('process.getBuiltinModule("module").createRequire(process.execPath)("electron").app.getAppPath()');
  const base = appPath.endsWith(`${path.sep}desktop`) ? path.dirname(appPath) : appPath;
  // bin/ 跟着后台那一半留在盘上：打 asar 时它在 app.asar.unpacked 里。
  const root = base.endsWith('.asar') ? `${base}.unpacked` : base;
  assert.ok(output.toolResult.includes(path.join(root, 'bin/mousecrew-recall')));
  app.save('recall.json', { window: window.id, output });
}

// 手机前端那个目录跟着后台留在盘上：打 asar 以后它在 app.asar.unpacked/desktop/renderer/dist-mobile，
// 后台按 src/../desktop/renderer/dist-mobile 找；找不着这里就回 404。
async function mobilePage(app) {
  const response = await fetch(`${app.base}/m/`, { signal: AbortSignal.timeout(10_000) });
  const body = await response.text();
  const contentType = response.headers.get('content-type') || '';
  assert.equal(response.status, 200);
  assert.match(contentType, /html/);
  assert.ok(body.length > 0);
  app.save('mobile-page.json', { status: response.status, contentType, bytes: body.length });
}

module.exports = { prepareHome, factoryWindow, chat, recall, mobilePage };
