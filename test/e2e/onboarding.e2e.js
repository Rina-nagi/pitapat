const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createWindowsCommand } = require('../windows-fake-command');

const ROOT = path.join(__dirname, '..', '..');
const DRIVER = path.join(__dirname, 'onboarding-driver.cjs');

const fakeClaude = marker => `const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') { process.stdout.write('{"loggedIn":true}\\n'); process.exit(0); }
if (args[0] === '--version') { process.stdout.write('2.1.0 (Claude Code)\\n'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(marker)}, 'model-process-started\\n');
process.exit(97);
`;
const fakeTailscale = "process.stderr.write('FAKE-TAILSCALE-BLOCKED\\n');\nprocess.exit(97);\n";

const { shellQuote } = require('../shell-quote');

function fakeCommand(bin, name, source) {
  if (process.platform === 'win32') {
    createWindowsCommand(bin, name, source);
    return;
  }
  const script = path.join(bin, `${name}.js`);
  fs.writeFileSync(script, source);
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`, { mode: 0o755 });
}

const listening = port => new Promise(resolve => {
  const socket = net.connect({ host: '127.0.0.1', port }, () => { socket.destroy(); resolve(true); });
  socket.on('error', () => resolve(false));
});

function keepForLane(t, root, lane, result) {
  try {
    fs.mkdirSync(lane, { recursive: true });
    fs.writeFileSync(path.join(lane, 'electron.stdout.log'), result.stdout ?? '');
    fs.writeFileSync(path.join(lane, 'electron.stderr.log'), result.stderr ?? '');
    for (const name of ['out', 'app-data']) {
      try { fs.cpSync(path.join(root, name), path.join(lane, name), { recursive: true }); } catch (error) { t.diagnostic(`not copied ${name}: ${error.code ?? error.message}`); }
    }
  } catch (error) { t.diagnostic(`not copied to ${lane}: ${error.code ?? error.message}`); }
}

test('a new user walks onboarding on the real App and only the first message starts the model', async t => {
  if (process.platform === 'linux') return t.skip('Linux desktop is out of scope: the desktop dependencies carry no Electron binary');
  assert.ok(fs.existsSync(path.join(ROOT, 'desktop/renderer/dist/index.html')), 'build the renderer first: npm --prefix desktop run build');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-e2e-onboarding-'));
  const home = path.join(root, 'home'), output = path.join(root, 'out'), tmp = path.join(root, 'tmp'), bin = path.join(root, 'bin');
  for (const dir of [home, output, tmp, bin]) fs.mkdirSync(dir);
  fakeCommand(bin, 'claude', fakeClaude(path.join(root, 'model-started')));
  fakeCommand(bin, 'tailscale', fakeTailscale);
  const { testElectron, testElectronEnv } = await import('../../desktop/renderer/test/test-electron.mjs');
  const result = spawnSync(testElectron(), [DRIVER], {
    cwd: ROOT, env: testElectronEnv({ home, tmp, bin, claudeConfig: path.join(root, 'claude'), extra: { E2E_ROOT: root, E2E_OUTPUT: output } }), encoding: 'utf8', timeout: 150_000,
  });
  const reportFile = path.join(output, 'live-report.json');
  const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null;
  const lane = process.env.CHECK_RESULT_DIR ? path.join(process.env.CHECK_RESULT_DIR, 'e2e-onboarding') : null;
  const diagnostic = [`kept ${[root, lane].filter(Boolean).join(' and ')}`, report?.error, report?.failureScreen, result.stderr?.slice(-4000)].filter(Boolean).join('\n');
  try {
    assert.equal(result.error, undefined, `${result.error}\n${diagnostic}`);
    assert.equal(result.status, 0, diagnostic);
    assert.ok(report && !report.error, diagnostic);
    assert.match(result.stdout, /^LIVE_ONBOARDING /m, diagnostic);
    assert.equal(report.login.modelProcessStartedBeforeFirstMessage, false, diagnostic);
    assert.equal(report.login.firstMessageSent, true, diagnostic);
    const config = JSON.parse(fs.readFileSync(path.join(report.userData, 'config.json'), 'utf8'));
    assert.equal(await listening(config.port), false, `the backend still listens on ${config.port} after the App quit\n${diagnostic}`);
  } catch (error) {
    if (lane) keepForLane(t, root, lane, result);
    throw error;
  }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch (error) { t.diagnostic(`left ${root}: ${error.code}`); }
});
