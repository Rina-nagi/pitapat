import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const DRIVER = fileURLToPath(new URL('./windows-focus-main-window-driver.cjs', import.meta.url));

// Her Mac is not where this belongs: these cases put real windows in front and take the
// keyboard focus. On Mac the same paths are covered by the fake app in the root tests.
const SKIP = process.platform !== 'win32'
  ? '会把测试窗口抢到她 Mac 的前台；Mac 这条由根测试里的假 app 守着'
  : false;

const SOGOU = home => path.join(home, 'AppData', 'LocalLow', 'SogouPY');
const CHROMIUM_CACHES = new Set(['GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache', 'ShaderCache']);

// Her IME keeps writing its own log into the fixture and never exits; a retry is the only
// thing that helps for that directory. Same judgement as windows-ssh-live.test.mjs.
function sogouHeldFile(error, home) {
  const relative = error.path && path.relative(SOGOU(home), error.path);
  if (!['EBUSY', 'EPERM'].includes(error.code)) return undefined;
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  return error.path;
}

// Anything else holding the fixture is ours or unknown, so the red has to say who: a retry
// would just hide it until the whole file fails without naming the process.
function processesUnder(root) {
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const escaped = root.replaceAll("'", "''");
  const script = `$rows=@(Get-CimInstance Win32_Process -Filter "ProcessId <> $PID" | Where-Object { $_.CommandLine -like '*${escaped}*' } | ForEach-Object { [pscustomobject]@{pid=[int]$_.ProcessId; commandLine=[string]$_.CommandLine} })
[Console]::WriteLine((ConvertTo-Json -InputObject $rows -Compress))`;
  const output = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
  const value = JSON.parse(output.trim() || '[]');
  return Array.isArray(value) ? value : [value];
}

function removeFixture(fixture) {
  try {
    rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  } catch (error) {
    const retained = sogouHeldFile(error, fixture.home);
    if (retained) {
      console.log('FOCUS_FIXTURE_STATUS ' + JSON.stringify({ retained, code: error.code }));
      return;
    }
    let holders;
    try { holders = processesUnder(fixture.root); }
    catch (failure) { holders = 'unreadable: ' + String(failure && failure.message).slice(0, 200); }
    throw new Error(`fixture ${fixture.root} could not be removed: ${error.code} ${error.path || ''}; command lines naming this root: ${JSON.stringify(holders)}`);
  }
}

// A cleanup error must never replace the error the test itself already hit.
function cleanupFixture(fixture, failure) {
  try { removeFixture(fixture); }
  catch (error) {
    if (!failure) throw error;
    console.error('FOCUS_FIXTURE_CLEANUP_ERROR ' + String(error && error.message));
  }
}

function harness(name) {
  const root = mkdtempSync(path.join(tmpdir(), `mousecrew-focus-${name}-`));
  const appData = path.join(root, 'appData');
  const dirs = {
    home: path.join(root, 'home'),
    appData,
    bin: path.join(root, 'bin'),
    tmp: path.join(root, 'tmp'),
    claudeConfig: path.join(root, 'claude-config'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dirs.bin, 'claude.cmd'), '@echo off\r\nexit /b 0\r\n');
  writeFileSync(path.join(dirs.bin, 'claude'), '#!/bin/sh\nexit 0\n');
  const page = path.join(root, 'probe.html');
  writeFileSync(page, '<!doctype html><meta charset="utf-8"><title>focus probe</title>'
    + '<body style="margin:0;background:#fff">focus probe</body>');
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

const LAST = samples => samples[samples.length - 1];

for (const [name, title] of [
  ['minimized', 'a second launch restores a minimized main window and gives it the focus'],
  ['covered', 'a second launch brings the covered main window back to the front'],
  ['closed', 'a second launch reopens the main window after it was closed while the app kept running'],
  ['renderer', 'the renderer reaches app:focus-main-window through the real preload and brings the window forward'],
]) {
  test(title, { skip: SKIP, timeout: 120000 }, async t => {
    const fixture = harness(name);
    let failure;
    try {
      const result = await runDriver({
        case: name,
        home: fixture.home,
        appData: fixture.appData,
        page: fixture.page,
        electron: testElectron(),
      }, fixture.env);
      console.log('TEST_ENV_NAMES ' + JSON.stringify(Object.keys(fixture.env).sort()));
      assert.equal(result.code, 0, result.stderr || result.stdout);
      const report = reported(result.stdout);
      console.log('CASE ' + JSON.stringify({ case: name, second: report.second, samples: report.samples, extra: report.extra, uncaught: report.uncaught }));
      assert.equal(report.prep.home, fixture.home);
      assert.equal(report.prep.appData, fixture.appData);
      assert.equal(report.prep.userData, path.join(fixture.appData, report.prep.internalName));
      // The main process must not answer a second launch or the renderer's request with an
      // uncaught error: Electron would turn it into a modal dialog nobody clicks on that machine.
      assert.deepEqual(report.uncaught, []);
      const last = LAST(report.samples);
      assert.equal(last.alive, true);
      assert.equal(last.visible, true);
      assert.equal(last.minimized, false);
      assert.equal(last.focused, true, 'the main window did not take the keyboard focus');
      assert.equal(last.focusedWindowIsMain, true, 'the main window is not the focused window');
      if (report.second) {
        assert.equal(report.second.exitCode, 0);
        assert.equal(report.second.hitLock, true, report.second.stderr);
        assert.doesNotMatch(report.second.stdout, /REPORT /);
      }
      if (name === 'minimized' || name === 'covered') {
        assert.equal(report.webContentsUnchanged, true, 'the running window was reloaded or replaced');
        assert.deepEqual(report.loadEvents, [], 'the running window reloaded');
      }
      if (name === 'closed') {
        assert.equal(report.extra.windowClosed && report.extra.appStillRunning, true);
        assert.notEqual(report.extra.newWindowId, report.extra.oldWindowId);
        assert.deepEqual(report.loadEvents.filter(event => event.id === report.extra.oldWindowId), []);
      }
      if (name === 'renderer') {
        assert.deepEqual(report.extra.invoke, { ok: true });
        assert.equal(report.extra.coveredFocused, true, 'the covering window never held the focus');
        assert.equal(report.second, null);
      }
      // Chromium's own caches churn on their own: the control interval shows it without any second
      // instance, and the closed case has the first instance open a fresh window. So those cache
      // directories are left out of `changed`; the second instance must never remove a file, or
      // rewrite one outside them, that the first one already had.
      console.log('DIR ' + JSON.stringify({ case: name, control: report.controlDelta, window: report.dirDelta }));
      assert.deepEqual(report.dirDelta.removed, []);
      assert.deepEqual(report.dirDelta.changed.filter(file => !CHROMIUM_CACHES.has(file.split('/')[0])), []);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      cleanupFixture(fixture, failure);
    }
  });
}