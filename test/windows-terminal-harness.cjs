'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

async function windowsTerminalHarness(t, scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-live-'));
  const home = path.join(root, 'home');
  const userData = path.join(root, 'userData');
  const bin = path.join(root, 'bin');
  for (const dir of [home, userData, bin]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nexit /b 97\r\n');
  const marker = 'W' + crypto.randomBytes(10).toString('hex');
  const pingDir = path.join(root, marker);
  fs.mkdirSync(pingDir);
  const ping = path.join(pingDir, 'ping.exe');
  const system32 = path.join(process.env.SystemRoot, 'System32');
  fs.copyFileSync(path.join(system32, 'ping.exe'), ping);
  for (const entry of fs.readdirSync(system32, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const mui = path.join(system32, entry.name, 'ping.exe.mui');
    if (fs.existsSync(mui)) {
      const language = path.join(pingDir, entry.name);
      fs.mkdirSync(language);
      fs.copyFileSync(mui, path.join(language, 'ping.exe.mui'));
    }
  }
  const program = path.join(root, 'descendant.cjs');
  fs.writeFileSync(program, `const fs=require('node:fs');const {spawn}=require('node:child_process');
const [mode,marker,gate]=process.argv.slice(2);
if(mode==='orphan-child'){setInterval(()=>console.log('TICK_'+marker),1000)}else if(mode==='child'){setInterval(()=>{},1000)}else{const child=spawn(process.execPath,[__filename,'child',marker,gate],{stdio:'inherit'});if(mode==='orphan'){setInterval(()=>{if(fs.existsSync(gate))process.exit(0)},50)}else{child.on('exit',()=>process.exit(0))}}`);
  const env = { SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive, WINDIR: process.env.WINDIR,
    COMSPEC: process.env.COMSPEC, PATHEXT: process.env.PATHEXT, NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS,
    PATH: [bin, path.join(process.env.SystemRoot, 'System32'), path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0')].join(';'), HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), TEMP: root, TMP: root };
  let finished = false;
  t.after(() => { if (finished) fs.rmSync(root, { recursive: true, force: true }); });
  const electron = require('../desktop/node_modules/electron');
  const driver = path.join(__dirname, 'windows-terminal-driver.cjs');
  const config = { scenario, home, userData, marker, ping, program, gate: path.join(root, 'gate'), node: process.execPath };
  const child = spawn(electron, [driver, JSON.stringify(config)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  let timer;
  const result = await Promise.race([
    new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }),
    new Promise(resolve => { timer = setTimeout(() => resolve(null), 75000); }),
  ]);
  clearTimeout(timer);
  console.log('TERMINAL_STDOUT ' + stdout);
  console.log('TERMINAL_STDERR ' + stderr);
  if (result === null) { child.kill(); assert.fail('terminal driver timed out'); }
  assert.equal(result, 0);
  const line = stdout.split(/\r?\n/).find(text => text.startsWith('REPORT '));
  assert.ok(line, 'terminal driver did not report');
  const report = JSON.parse(line.slice(7));
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.remaining, []);
  assert.equal(report.home, home);
  assert.equal(report.userData, userData);
  if (scenario !== 'cold') assert.equal(report.profileLoaded, true);
  if (scenario === 'orphan') {
    assert.equal(report.terminalRetained, true);
    assert.equal(report.orphanAliveAfterWait, true);
    assert.ok(Number.isFinite(report.destroyMs) && report.destroyMs <= 30000);
    assert.equal(report.hostAndOrphanGone, true);
  }
  if (scenario === 'ping') assert.ok(Number.isFinite(report.firstCmdletSeconds) && report.firstCmdletSeconds >= 0);
  finished = true;
}

module.exports = windowsTerminalHarness;
