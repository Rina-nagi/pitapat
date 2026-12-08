import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const DRIVER = fileURLToPath(new URL('./windows-menu-bar-keys-driver.cjs', import.meta.url));

// Her Mac is not where this belongs: the menu bar hangs off each window only on Windows/Linux,
// and every case puts real windows in front. On Mac the same paths are held down by the root
// tests desktop-menu, desktop-architecture and desktop-browser-popout.
const SKIP = process.platform !== 'win32'
  ? '菜单栏只在 Windows / Linux 挂在窗口上；Mac 这边由 desktop-menu、desktop-architecture、desktop-browser-popout 三份根测试守着'
  : false;

function harness(t, name) {
  const root = mkdtempSync(path.join(tmpdir(), `mousecrew-menu-${name}-`));
  const dirs = {
    home: path.join(root, 'home'),
    userData: path.join(root, 'userData'),
    bin: path.join(root, 'bin'),
    tmp: path.join(root, 'tmp'),
    claudeConfig: path.join(root, 'claude-config'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dirs.bin, 'claude.cmd'), '@echo off\r\nexit /b 0\r\n');
  writeFileSync(path.join(dirs.bin, 'claude'), '#!/bin/sh\nexit 0\n');
  const page = path.join(root, 'probe.html');
  writeFileSync(page, '<!doctype html><meta charset="utf-8"><title>menu probe</title>'
    + '<body style="margin:0;background:#fff"><textarea id="area" style="width:600px;height:400px"></textarea></body>');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = testElectronEnv({ home: dirs.home, claudeConfig: dirs.claudeConfig, bin: dirs.bin, tmp: dirs.tmp });
  return { ...dirs, root, page, env };
}

async function runDriver(config, env) {
  const child = spawn(testElectron(), [DRIVER, JSON.stringify(config)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { code, stdout, stderr };
}

function reported(stdout) {
  const found = stdout.split(/\r?\n/).filter(line => line.startsWith('REPORT ')).pop();
  assert.ok(found, 'the driver never reported: ' + stdout);
  return JSON.parse(found.slice('REPORT '.length));
}

function tagged(stdout, tag) {
  const found = stdout.split(/\r?\n/).filter(line => line.startsWith(tag + ' ')).pop();
  return found ? JSON.parse(found.slice(tag.length + 1)) : null;
}

const titles = [
  ['main-menu-hidden', 'the main window starts without a menu bar on Windows'],
  ['alt-shows-menu', 'Alt brings the main window menu bar out on Windows'],
  ['popout-menu-hidden', 'the popout window starts without a menu bar and never flashes one'],
  ['popout-ctrl-w', 'Ctrl+W from the popout page returns the browser to the main window'],
  ['view-ctrl-w', 'Ctrl+W from the browser view page returns the browser to the main window'],
  ['main-ctrl-w', 'Ctrl+W in the main window input leaves the window, its text and the popout alone'],
  ['edit-keys', 'the edit keys apply once each in the main window input'],
  ['quit-with-popout', 'the quit item ends the app with a popout open'],
];

for (const [name, title] of titles) {
  test(title, { skip: SKIP, timeout: 120000 }, async t => {
    const fixture = harness(t, name);
    const result = await runDriver({
      case: name,
      home: fixture.home,
      userData: fixture.userData,
      page: fixture.page,
      electron: testElectron(),
    }, fixture.env);
    console.log('TEST_ENV_NAMES ' + JSON.stringify(Object.keys(fixture.env).sort()));
    // 「退出」那格要分得开两件事：驱动根本没请求退出（没有 BEFORE_QUIT，是测试的问题），
    // 还是请求了、弹出窗把退出挡住了（有 BEFORE_QUIT 又 QUIT_BLOCKED，才是停点 4）。
    const beforeQuit = tagged(result.stdout, 'BEFORE_QUIT');
    const quitBlocked = tagged(result.stdout, 'QUIT_BLOCKED');
    assert.equal(result.code, 0, beforeQuit && quitBlocked
      ? 'STOP-POINT-4 quitting with a popout open was blocked: ' + result.stdout
      : (result.stderr || result.stdout));
    const report = reported(result.stdout);
    console.log('CASE ' + JSON.stringify({ case: name, extra: report.extra, created: report.created, uncaught: report.uncaught }));
    assert.equal(report.prep.home, fixture.home);
    assert.equal(report.prep.userData, fixture.userData);
    // Nothing may fall through to an uncaught error in the main process: Electron would turn
    // it into a modal dialog nobody clicks on that machine.
    assert.deepEqual(report.uncaught, []);

    if (name === 'main-menu-hidden' || name === 'popout-menu-hidden') {
      const snapshot = name === 'main-menu-hidden' ? report.extra.mainCreated : report.extra.popoutCreated;
      assert.ok(snapshot, 'the window was never seen being created');
      assert.equal(snapshot.menuBarVisible, false, 'the menu bar was showing when the window came up');
      assert.equal(snapshot.menuBarAutoHide, true, 'the window did not ask for a menu bar that stays hidden');
      const now = name === 'main-menu-hidden' ? report.extra.mainNow : report.extra.popoutNow;
      assert.deepEqual(now, { visible: false, autoHide: true });
      const samples = report.extra.samples || [];
      assert.deepEqual(samples.filter(sample => sample.visible), [], 'the menu bar was on screen at some point');
    }
    if (name === 'alt-shows-menu') {
      assert.equal(report.extra.before.visible, false, 'the menu bar has to start hidden for Alt to mean anything');
      assert.equal(report.extra.before.autoHide, true);
      assert.equal(report.extra.after.visible, true, 'Alt never brought the menu bar out');
    }
    if (name === 'popout-ctrl-w' || name === 'view-ctrl-w') {
      assert.equal(report.extra.focusedBefore, true);
      if (name === 'view-ctrl-w') assert.equal(report.extra.viewFocusedBefore, true, 'the browser view page never held the keyboard focus');
      assert.equal(report.extra.returned, true, 'the popout never went back to the main window');
      assert.equal(report.extra.mainAlive, true);
      assert.equal(report.extra.viewBackOnMain, true, 'the browser view did not go back to the main window');
      assert.deepEqual(report.extra.windowsLeft, [report.created[0].id], 'only the main window may be left');
    }
    if (name === 'main-ctrl-w') {
      assert.equal(report.extra.focusedBefore, true);
      assert.equal(report.extra.beforeValue, 'abc');
      assert.equal(report.extra.afterValue, 'abc', 'Ctrl+W changed the input text');
      assert.equal(report.extra.mainAlive, true, 'Ctrl+W closed the main window');
      assert.equal(report.extra.popoutOpen, true, 'Ctrl+W closed the popout from the main window');
      assert.equal(report.extra.viewWithPopout, true, 'Ctrl+W recalled the browser view from the main window');
    }
    if (name === 'edit-keys') {
      const count = (state, inputType) => state.events.filter(event => event === inputType).length;
      const { typed, undo1, undo2, redo1, selected } = report.extra;
      assert.equal(typed.value, 'abc');
      // 打字拆成了 3 步：按一次只许撤一格（两格就是菜单里的撤销又替她撤了一遍），重做同理。
      assert.equal(undo1.value, 'ab', 'one Ctrl+Z must undo one typed step');
      assert.equal(count(undo1, 'historyUndo'), 1, 'one Ctrl+Z must undo exactly once');
      assert.equal(undo2.value, 'a', 'the second Ctrl+Z must undo one more step');
      assert.equal(count(undo2, 'historyUndo'), 1);
      assert.equal(redo1.value, 'ab', 'one Ctrl+Y must redo one step');
      assert.equal(count(redo1, 'historyRedo'), 1, 'one Ctrl+Y must redo exactly once');
      assert.equal(selected.value, 'ab', 'Ctrl+A changed the text');
      assert.equal(selected.selectionStart, 0);
      assert.equal(selected.selectionEnd, 2, 'Ctrl+A did not select the whole input');
    }
    if (name === 'quit-with-popout') {
      const quit = report.extra.quit;
      assert.ok(quit, 'the service menu has no quit item');
      assert.equal(quit.label, '退出');
      assert.equal(quit.role, 'quit');
      assert.equal(quit.last, true, 'quit must be the last item of the service menu');
      assert.equal(quit.before, 'separator', 'the separator before quit is missing');
      // 44.4.5 读回来是 null（不是 undefined）：两种都表示「这个角色没带快捷键」。
      assert.ok(quit.accelerator === null || quit.accelerator === undefined,
        'the quit role brought a shortcut on Windows: ' + JSON.stringify(quit.accelerator));
      assert.equal(report.extra.popoutOpen, true);
      assert.ok(beforeQuit, 'the driver never reached the quit role (test problem, not stop point 4): ' + result.stdout);
      const closedAt = tagged(result.stdout, 'QUIT');
      assert.ok(closedAt, 'the app never reached its quit event: ' + result.stdout + result.stderr);
      assert.deepEqual(closedAt.windowsLeft, [], 'windows were still open at quit');
      const ids = report.created.map(row => row.id).sort((left, right) => left - right);
      assert.deepEqual(closedAt.closed.filter(id => ids.includes(id)).sort((left, right) => left - right), ids);
    }
  });
}