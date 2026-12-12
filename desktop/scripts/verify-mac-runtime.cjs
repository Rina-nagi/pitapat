const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const PackageApp = require('./package-app.cjs');
const { packageFakeModel, packageReply } = require('./package-fake-model.cjs');
const checks = require('./package-runtime-checks.cjs');
const renderer = require('./package-renderer-checks.cjs');
const packageDirectory = require('./package-directory.cjs');
const packageCandidate = require('./package-candidate.cjs');
const { version } = require('../../package.json');

// 侧栏标签按设备存：源码那轮开着的 package-proof.md 不关，包那轮选回这扇窗时会被恢复、把文档多画一遍，C014 两边就不是各画一遍了。
async function recordSourceConsole(source) {
  const report = renderer.consoleReport(source);
  await renderer.closeFile(source, 'package-proof.md');
  return report;
}

async function checkBackendRuntime(packaged, executable) {
  await require('./verify-voice-runtime.cjs')({
    root: path.join(packaged.bundle, 'Contents/Resources/app.asar.unpacked'), executable, electron: true,
  });
  await checks.mobilePage(packaged);
}

async function verifyMacRuntime({ executable, evidence, packageRoot, candidate }) {
  if (process.platform !== 'darwin') throw new Error('Run the Mac runtime verification on macOS.');
  const root = path.resolve(__dirname, '../..');
  assert.equal(packageCandidate(process.env), candidate);
  packageDirectory(evidence, root);
  fs.mkdirSync(evidence, { mode: 0o700 });
  const temporary = path.join(evidence, 'temporary');
  fs.mkdirSync(temporary, { mode: 0o700 });
  let active = null, model = null, result = null, failure = null;
  async function stopActive() {
    const app = active;
    active = null;
    if (app) await app.stop();
  }
  try {
    model = await packageFakeModel(evidence);
    const home = path.join(temporary, 'home');
    checks.prepareHome(home, model.baseUrl);
    const source = active = new PackageApp({ executable: path.join(root, 'desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
      args: [path.join(root, 'desktop')], home, evidence: path.join(evidence, 'source'), packageRoot });
    const sourceInfo = await source.start();
    assert.equal(sourceInfo.packaged, false);
    assert.equal(source.health.version, version);
    const sourceWindow = await checks.factoryWindow(source, 'companion', 'Package source history');
    const sourceNonce = await checks.chat(source, sourceWindow, 'SOURCE');
    await checks.recall(source, sourceWindow, sourceNonce, model.requests);
    await renderer.markdown(source, sourceWindow.id);
    const sourceConsole = await recordSourceConsole(source);
    await source.duplicate(executable, []);
    await stopActive();

    const packaged = active = new PackageApp({ executable, args: [], home, evidence: path.join(evidence, 'packaged'), packageRoot });
    const packagedInfo = await packaged.start();
    assert.equal(packagedInfo.packaged, true);
    assert.equal(packagedInfo.version, version);
    assert.equal(packaged.health.version, version);
    assert.equal(packagedInfo.userData, sourceInfo.userData);
    const carried = await packaged.api('GET', `/api/agent/${sourceWindow.id}/history`);
    assert.ok(carried.messages.some(item => item.role === 'user' && item.content.includes(sourceNonce)));
    assert.ok(carried.messages.some(item => item.role === 'assistant' && item.content.includes(packageReply(sourceNonce))));
    await renderer.selectWindow(packaged, sourceWindow.id);
    await PackageApp.until(() => packaged.renderer.evaluate(`document.body.textContent.includes(${JSON.stringify(packageReply(sourceNonce))})`), 'source conversation is visible after switching to the official package', 15_000);
    packaged.save('source-history-carryover.json', { window: sourceWindow.id, nonce: sourceNonce, history: carried, visible: true });

    await checkBackendRuntime(packaged, executable);
    const packageWindow = await checks.factoryWindow(packaged, 'companion', 'Packaged Pi');
    const packageNonce = await checks.chat(packaged, packageWindow, 'PACKAGE');
    await checks.recall(packaged, packageWindow, packageNonce, model.requests);
    await renderer.markdown(packaged, sourceWindow.id);
    try { await renderer.terminal(packaged); } catch (error) {
      packaged.save('terminal-failure.json', { message: error.message, console: renderer.consoleReport(packaged) });
      throw error;
    }
    await renderer.version(packaged, version);
    const packagedConsole = renderer.consoleReport(packaged);
    packaged.save('console-comparison.json', { source: sourceConsole, packaged: packagedConsole });
    const consoleComparison = renderer.compareConsole(sourceConsole, packagedConsole);
    result = { candidate, version, sourceInfo, packagedInfo, sourceWindow: sourceWindow.id, sourceNonce,
      packageWindow: packageWindow.id, packageNonce, sourceHistoryCarried: true, singleInstance: true, recall: true,
      voiceNativeRuntime: true, markdownAndMermaid: true, xtermAndPty: true, icons: true, settingsVersion: true, rendererConsole: consoleComparison };
  } catch (error) {
    failure = error;
  } finally {
    try { await stopActive(); } catch (error) { failure = failure ? new AggregateError([failure, error], 'Runtime and cleanup failed.') : error; }
    try { if (model) await model.close(); } catch (error) { failure = failure ? new AggregateError([failure, error], 'Runtime and model cleanup failed.') : error; }
  }
  if (failure) throw failure;
  assert.equal(packageCandidate(process.env), candidate);
  assert.ok(fs.realpathSync(temporary).startsWith(`${fs.realpathSync(evidence)}${path.sep}`));
  const removed = fs.readdirSync(temporary);
  fs.rmSync(temporary, { recursive: true });
  fs.writeFileSync(path.join(evidence, 'result.json'), `${JSON.stringify({ ...result, temporaryRemoved: removed, processesRemaining: 0 }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`MAC_RUNTIME_PASS version=${version} source_history=true single_instance=true default_brain_pi=true recall=true xterm=true markdown_mermaid=true icons=true renderer_console_matches_source=true voice_native=true processes_remaining=0 temporary_removed=true`);
  return result;
}

module.exports = verifyMacRuntime;

if (require.main === module) {
  const [executable, evidence, packageRoot, candidate] = process.argv.slice(2);
  verifyMacRuntime({ executable, evidence, packageRoot, candidate }).catch(error => {
    console.error(error.stack);
    if (error.errors) for (const item of error.errors) console.error(item.stack);
    process.exitCode = 1;
  });
}
