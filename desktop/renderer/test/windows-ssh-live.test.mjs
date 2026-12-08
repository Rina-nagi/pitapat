import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testElectron } from './test-electron.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await pause(100);
  }
  throw new Error(`timed out: ${label}`);
}
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function command(file, args, env) {
  return execFileSync(file, args, { env, windowsHide: true, encoding: 'utf8', timeout: 20000 });
}
function slash(value) { return value.replaceAll('\\', '/'); }
function unixPath(value) { const p = slash(value); return `/${p[0].toLowerCase()}${p.slice(2)}`; }
function powershellJson(script) {
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const output = command(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], process.env);
  const value = JSON.parse(output.trim() || '[]');
  return Array.isArray(value) ? value : [value];
}
const PROCESS_TABLE = `$ErrorActionPreference='Stop'
$rows=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object {
  if($null -eq $_.CreationDate){ return }
  [pscustomobject]@{pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; birthMs=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}
})
[Console]::WriteLine((ConvertTo-Json -InputObject $rows -Compress))`;
// 照 kit/core/background/windowsProcessStop.js 的 nativeTreeRows：按 ppid 串子孙，出生更早的行不算这一支。
function nativeTree(rootPid) {
  const rows = powershellJson(PROCESS_TABLE);
  const root = rows.find(row => row.pid === rootPid);
  if (!root) return [];
  const owned = new Map([[root.pid, root]]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      const parent = owned.get(row.ppid);
      if (parent && row.birthMs >= parent.birthMs && !owned.has(row.pid)) { owned.set(row.pid, row); changed = true; }
    }
  }
  return [...owned.values()];
}
function processRows() { return powershellJson(PROCESS_TABLE); }
function commandLinesOf(pids) {
  if (!pids.length) return [];
  const filter = pids.map(pid => `$_.ProcessId -eq ${Number(pid)}`).join(' -or ');
  return powershellJson(`@(Get-CimInstance Win32_Process | Where-Object { ${filter} } | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; command=$_.CommandLine } })`);
}
async function waitGone(rows, timeoutMs = 15000) {
  const started = Date.now();
  for (;;) {
    const current = processRows();
    const alive = rows.filter(row => current.some(now => now.pid === row.pid && now.birthMs === row.birthMs));
    if (!alive.length || Date.now() - started >= timeoutMs) return { waitedMs: Date.now() - started, alive };
    await pause(150);
  }
}
const LOG_HOLDER_PROBE = `$ErrorActionPreference='Stop'
try {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class MousecrewLogHolder {
  [StructLayout(LayoutKind.Sequential)]
  struct RM_FILETIME { public uint dwLowDateTime; public uint dwHighDateTime; }
  [StructLayout(LayoutKind.Sequential)]
  struct RM_UNIQUE_PROCESS { public int dwProcessId; public RM_FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  static extern int RmStartSession(out uint handle, int flags, string key);
  [DllImport("rstrtmgr.dll")]
  static extern int RmEndSession(uint handle);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  static extern int RmRegisterResources(uint handle, uint files, string[] names, uint apps, RM_UNIQUE_PROCESS[] appList, uint services, string[] serviceNames);
  [DllImport("rstrtmgr.dll")]
  static extern int RmGetList(uint handle, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);
  public static string[] Who(string path) {
    uint handle;
    int code = RmStartSession(out handle, 0, Guid.NewGuid().ToString());
    if (code != 0) throw new Exception("RmStartSession " + code);
    try {
      code = RmRegisterResources(handle, 1, new string[] { path }, 0, null, 0, null);
      if (code != 0) throw new Exception("RmRegisterResources " + code);
      uint needed = 0, count = 0, reasons = 0;
      code = RmGetList(handle, out needed, ref count, null, ref reasons);
      if (code == 234 && needed > 0) {
        var buffer = new RM_PROCESS_INFO[needed];
        count = needed;
        code = RmGetList(handle, out needed, ref count, buffer, ref reasons);
        if (code != 0) throw new Exception("RmGetList " + code);
        var found = new List<string>();
        for (int index = 0; index < count; index++) found.Add(buffer[index].Process.dwProcessId + " " + buffer[index].strAppName);
        return found.ToArray();
      }
      if (code != 0) throw new Exception("RmGetList " + code);
      return new string[0];
    } finally { RmEndSession(handle); }
  }
}
'@
[Console]::WriteLine((ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ ok = $true; holders = @([MousecrewLogHolder]::Who('__PATH__')) })))
} catch {
[Console]::WriteLine((ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ ok = $false; error = $_.Exception.Message })))
}`;
function logHolders(file) {
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = LOG_HOLDER_PROBE.replace('__PATH__', file.replaceAll("'", "''"));
  try {
    const output = command(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], process.env);
    const parsed = JSON.parse(output.trim().split(/\r?\n/).filter(Boolean).pop());
    if (!parsed.ok) return { unread: String(parsed.error).slice(0, 300) };
    return { holders: parsed.holders };
  } catch (error) {
    return { unread: String(error.message).slice(0, 300) };
  }
}

function closeChild(child, addOwned) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const finished = new Promise(resolve => child.once('close', resolve));
  let tracked = null;
  let trackError = null;
  try { tracked = nativeTree(child.pid); } catch (error) { trackError = error; }
  if (tracked) addOwned?.(tracked);
  try {
    command('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], process.env);
  } catch (error) {
    // taskkill 报树里某个子进程「找不到」不等于树还在：重读一次进程表再认，照产品的判法（⛔ 凭报错的字）。
    // 读表本身失败就认不了：先重读一次，还不行照失败报，⛔ 当成没东西要认。
    let current = null;
    let readError = null;
    try { current = powershellJson(PROCESS_TABLE); } catch (failure) { readError = failure; }
    const rows = tracked || [];
    const surviving = current ? rows.filter(row => current.some(now => now.pid === row.pid && now.birthMs === row.birthMs)) : [];
    console.log('SSH_LIVE_TASKKILL ' + JSON.stringify({ pid: child.pid, status: error.status, stderr: String(error.stderr || '').trim().slice(0, 400),
      tracked: rows.length, tableRead: readError ? `failed: ${String(readError.message).slice(0, 200)}` : 'ok', surviving }));
    if (readError) throw new Error(`taskkill ${child.pid} 退出码 ${error.status}；重读进程表失败（${String(readError.message).slice(0, 200)}）⇒ 认不了这棵树停没停`);
    if (!tracked) throw new Error(`taskkill ${child.pid} 退出码 ${error.status}；taskkill 之前读进程表失败（${String(trackError?.message || 'unknown').slice(0, 200)}），没有基线 ⇒ 认不了`);
    if (surviving.length) throw new Error(`taskkill ${child.pid} 退出码 ${error.status}，重读进程表这棵树还有 ${JSON.stringify(surviving)}`);
  }
  return finished;
}

test('Windows SSH devices use isolated native ssh for commands, forwards, reconnection and terminal', {
  skip: process.platform !== 'win32', timeout: 180000,
}, async t => {
  const systemRoot = process.env.SystemRoot;
  const ssh = path.join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe');
  const sshd = path.join(systemRoot, 'System32', 'OpenSSH', 'sshd.exe');
  const keygen = path.join(systemRoot, 'System32', 'OpenSSH', 'ssh-keygen.exe');
  if (!fs.existsSync(sshd)) return t.skip('系统没有安装 sshd.exe');
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const ps = code => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')];
  const system = JSON.parse(command(powershell, ps("$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $profile=(Get-CimInstance Win32_UserProfile | Where-Object SID -eq $sid).LocalPath; if(!$profile){throw 'profile unavailable'}; [pscustomobject]@{programData=[Environment]::GetFolderPath('CommonApplicationData');profile=$profile}|ConvertTo-Json -Compress"), process.env));
  const env = { ...process.env, ProgramData: system.programData };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mou792-live-'));
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(path.join(home, '.config', 'mousecrew'), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@exit /b 97\r\n');
  env.HOME = home;
  env.USERPROFILE = home;
  env.PATH = `${bin};${env.PATH}`;
  const sensitive = [path.join(system.programData, 'ssh'), path.join(system.programData, 'ssh', 'sshd_config'),
    ...['config', 'authorized_keys', 'known_hosts'].map(name => path.join(system.profile, '.ssh', name))];
  const metadata = () => sensitive.map(file => {
    try { const stat = fs.statSync(file); return { exists: true, size: stat.size, mtimeMs: stat.mtimeMs }; }
    catch (error) { if (error.code === 'ENOENT') return { exists: false }; throw error; }
  });
  const before = metadata();
  let daemon, daemonClosed, server, echo, controlServer, driverProcess;
  let driverReport, failure, echoDirection;
  let echoSequence = 0;
  const echoErrors = [];
  const controlProgress = (action, state) => {
    if (process.env.CHECK_RESULT_DIR) fs.appendFileSync(path.join(process.env.CHECK_RESULT_DIR, 'mou792-control-progress.jsonl'), JSON.stringify({ time: new Date().toISOString(), action, state }) + '\n');
  };
  const port = await freePort();
  const serverPort = await freePort();
  const hostKey = path.join(root, 'host_key');
  const userKey = path.join(root, 'user_key');
  const authorized = path.join(root, 'authorized_keys');
  const sshConfig = path.join(root, 'ssh_config');
  const sshdConfig = path.join(root, 'sshd_config');
  const bash = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const ownedRows = [];
  const ownedSeen = new Set();
  let ownedUnreadable = null;
  const addOwned = rows => {
    for (const row of rows) {
      const key = `${row.pid}:${row.birthMs}`;
      if (ownedSeen.has(key)) continue;
      ownedSeen.add(key);
      ownedRows.push(row);
    }
  };
  const trackOwned = pid => {
    try { addOwned(nativeTree(pid)); return true; }
    catch (error) { ownedUnreadable = String(error.message).slice(0, 300); return false; }
  };
  const stopDaemon = async () => {
    if (!daemon) return;
    const tracked = daemon.exitCode === null && daemon.signalCode === null ? trackOwned(daemon.pid) : true;
    await closeChild(daemon, addOwned);
    await daemonClosed;
    daemon = null;
    if (!tracked) console.error('SSH_OWNED_TRACK_ERROR ' + JSON.stringify({ daemon: 'exit', error: ownedUnreadable }));
  };
  try {
    assert.ok(fs.existsSync(bash), '测试需要 Git 自带的 bash');
    for (const key of [hostKey, userKey]) command(keygen, ['-q', '-t', 'ed25519', '-N', '', '-f', key], env);
    const aclScript = `$me=[Security.Principal.WindowsIdentity]::GetCurrent().Name; ${[hostKey, userKey].map(file => `icacls '${file.replaceAll("'", "''")}' /inheritance:r /grant:r ($me+':F') '*S-1-5-18:F' '*S-1-5-32-544:F'; if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}`).join('; ')}`;
    command(powershell, ps(aclScript), env);
    const remote = path.join(root, 'remote.cjs');
    const remoteCmd = path.join(root, 'remote.cmd');
    fs.writeFileSync(remote, `const {spawn}=require('node:child_process');const env={...process.env,HOME:${JSON.stringify(home)},SHELL:'/bin/bash'};const c=spawn(${JSON.stringify(bash)},['-c',process.env.SSH_ORIGINAL_COMMAND||'exec /bin/bash -l'],{env,stdio:'inherit'});c.on('exit',(code)=>process.exit(code??1));c.on('error',()=>process.exit(1));`);
    fs.writeFileSync(remoteCmd, `@"${process.execPath}" "${remote}"\r\n`);
    fs.writeFileSync(authorized, `command="${slash(remoteCmd)}" ${fs.readFileSync(userKey + '.pub', 'utf8').trim()}\n`);
    const hostPublic = fs.readFileSync(hostKey + '.pub', 'utf8').trim().split(/\s+/);
    const known = path.join(root, 'known_hosts');
    const globalKnown = path.join(root, 'global_known_hosts');
    fs.writeFileSync(known, `[127.0.0.1]:${port} ${hostPublic[0]} ${hostPublic[1]}\n`);
    fs.writeFileSync(globalKnown, '');
    fs.writeFileSync(sshConfig, `Host mouse792\n HostName 127.0.0.1\n Port ${port}\n User ${os.userInfo().username}\n IdentityFile "${slash(userKey)}"\n IdentitiesOnly yes\n IdentityAgent none\n StrictHostKeyChecking yes\n UserKnownHostsFile "${slash(known)}"\n GlobalKnownHostsFile "${slash(globalKnown)}"\n`);
    fs.writeFileSync(sshdConfig, [`Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${slash(hostKey)}`,
      `PidFile ${slash(path.join(root, 'sshd.pid'))}`, `AuthorizedKeysFile ${slash(authorized)}`,
      'StrictModes no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no',
      'PubkeyAuthentication yes', 'AllowTcpForwarding yes', 'LogLevel DEBUG1'].join('\n') + '\n');
    command(sshd, ['-t', '-f', sshdConfig], env);
    const startDaemon = async () => {
      daemon = spawn(sshd, ['-D', '-f', sshdConfig, '-E', path.join(root, 'sshd.log')], { env, windowsHide: true, stdio: 'ignore' });
      daemonClosed = new Promise(resolve => daemon.once('close', resolve));
      daemon.on('error', () => {});
      await waitFor(async () => {
        if (daemon.exitCode !== null) throw new Error(`temporary sshd exited ${daemon.exitCode}`);
        try { const socket = net.connect(port, '127.0.0.1'); await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); }); socket.destroy(); return true; } catch { return false; }
      }, 'temporary sshd listening');
    };
    const random = crypto.randomUUID();
    server = http.createServer((req, res) => {
      if (req.url === '/healthz') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ version: '1', capabilities: [] })); }
      else res.end(random);
    });
    await new Promise(resolve => server.listen(serverPort, '127.0.0.1', resolve));
    const token = path.join(root, 'token.json');
    fs.writeFileSync(token, JSON.stringify({ token: random }));
    fs.writeFileSync(path.join(home, '.config', 'mousecrew', 'server.json'), JSON.stringify({ port: serverPort, tokenFile: unixPath(token) }));
    await startDaemon();
    echo = net.createServer(socket => {
      const direction = echoDirection;
      const sequence = ++echoSequence;
      socket.on('error', error => echoErrors.push({ direction, sequence, code: error.code, message: error.message }));
      socket.end(random);
    });
    await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve));
    let control = Promise.resolve();
    controlServer = net.createServer(socket => {
      let data = '';
      socket.on('error', error => controlProgress('socket', error.code));
      socket.on('data', chunk => {
        data += chunk.toString();
        if (!data.includes('\n')) return;
        const action = data.trim();
        data = '';
        controlProgress(action, 'received');
        control = control.then(async () => {
          if (action === 'STOP') await stopDaemon();
          else if (action === 'START') await startDaemon();
          else if (action === 'ECHO L' || action === 'ECHO R') echoDirection = action.slice(-1);
          else throw new Error('unexpected driver control');
          socket.end('ok\n', () => controlProgress(action, 'sent-ok'));
        }).catch(error => {
          controlProgress(action, `failed-${error.message}`);
          socket.end('error\n');
        });
      });
    });
    await new Promise(resolve => controlServer.listen(0, '127.0.0.1', resolve));
    const page = path.join(root, 'page.html');
    fs.writeFileSync(page, '<!doctype html><title>isolated SSH test</title>');
    const appData = path.join(root, 'app-data');
    const userData = path.join(appData, 'mousecrew-desktop');
    const driver = fileURLToPath(new URL('./windows-ssh-terminal-driver.cjs', import.meta.url));
    driverProcess = spawn(testElectron(), [driver, JSON.stringify({ root, home, appData, page,
      ssh, sshConfig, marker: random, echoPort: echo.address().port, controlPort: controlServer.address().port })], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    driverProcess.stdout.on('data', chunk => { stdout += chunk.toString(); });
    driverProcess.stderr.on('data', chunk => { stderr += chunk; });
    let timer;
    const code = await Promise.race([
      new Promise((resolve, reject) => { driverProcess.once('error', reject); driverProcess.once('close', resolve); }),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 140000); }),
    ]);
    clearTimeout(timer);
    if (code === null) {
      await closeChild(driverProcess, addOwned);
      if (process.env.CHECK_RESULT_DIR) {
        fs.writeFileSync(path.join(process.env.CHECK_RESULT_DIR, 'mou792-driver-timeout.stdout.log'), stdout);
        fs.writeFileSync(path.join(process.env.CHECK_RESULT_DIR, 'mou792-driver-timeout.stderr.log'), stderr);
      }
      console.log('SSH_DRIVER_TIMEOUT_STDOUT\n' + stdout);
      console.error('SSH_DRIVER_TIMEOUT_STDERR\n' + stderr);
      throw new Error('SSH driver timed out');
    }
    await control;
    const line = stdout.split(/\r?\n/).find(value => value.startsWith('SSH_DRIVER_REPORT '));
    assert.ok(line, stderr || stdout);
    driverReport = JSON.parse(line.slice('SSH_DRIVER_REPORT '.length));
    if (process.env.CHECK_RESULT_DIR) fs.writeFileSync(path.join(process.env.CHECK_RESULT_DIR, 'mou792-ssh-diagnostics.log'), driverReport.diagnostics || '');
    console.log('SSH_DRIVER_STATUS ' + JSON.stringify({ code, error: driverReport.error, occupied: driverReport.occupied, stderr }));
    assert.equal(code, 0, stderr);
    assert.equal(driverReport.error, undefined, stderr);
    assert.equal(driverReport.home, home);
    assert.equal(driverReport.appData, appData);
    assert.equal(driverReport.userData, userData);
    assert.equal(driverReport.typed, true);
    assert.equal(driverReport.resized, true);
    assert.equal(driverReport.remaining, 0);
    assert.deepEqual(driverReport.sshExecutables.map(value => value.toLowerCase()), [ssh.toLowerCase()]);
    assert.equal(driverReport.registry[0].sshTarget, 'mouse792');
    console.log('SSH_LIVE_RESULT ' + JSON.stringify({ before, after: metadata(), ...driverReport, diagnostics: undefined }));
    assert.deepEqual(metadata(), before);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      if (driverProcess && driverProcess.exitCode === null && driverProcess.signalCode === null) {
        trackOwned(driverProcess.pid);
        await closeChild(driverProcess, addOwned);
      }
      await stopDaemon();
      if (server) await new Promise(resolve => server.close(resolve));
      if (echo) await new Promise(resolve => echo.close(resolve));
      if (controlServer) await new Promise(resolve => controlServer.close(resolve));
      console.log('SSH_ECHO_STATUS ' + JSON.stringify({ connections: echoSequence, errors: echoErrors }));
      const stopped = ownedUnreadable ? { waitedMs: 0, alive: [], unreadable: ownedUnreadable } : await waitGone(ownedRows);
      const commands = stopped.alive.length ? commandLinesOf(stopped.alive.map(row => row.pid)) : [];
      let leftInFixture = [];
      try { leftInFixture = fs.readdirSync(root); } catch { leftInFixture = []; }
      console.log('SSH_OWNED_STOP ' + JSON.stringify({ waitedMs: stopped.waitedMs, unreadable: stopped.unreadable,
        alive: stopped.alive.map(row => ({ pid: row.pid, birthMs: row.birthMs, command: (commands.find(one => one.pid === row.pid) || {}).command })) }));
      if (stopped.unreadable) throw new Error(`收尾读不出进程表（${stopped.unreadable}）⇒ 认不了我们自己起的 ssh / sshd 退没退；假家里剩 [${leftInFixture.join(',') || '空'}]`);
      if (stopped.alive.length) {
        throw new Error(`收尾等 ${stopped.waitedMs}ms，我们自己起的 ssh / sshd 还没退干净：`
          + `${stopped.alive.map(row => `${row.pid} ${(commands.find(one => one.pid === row.pid) || {}).command || '命令行读不出'}`).join(' / ')}；`
          + `假家里剩 [${leftInFixture.join(',') || '空'}]`);
      }
      if (process.env.CHECK_RESULT_DIR) {
        const log = path.join(root, 'sshd.log');
        if (fs.existsSync(log)) {
          for (let attempt = 0; ; attempt++) {
            try { fs.copyFileSync(log, path.join(process.env.CHECK_RESULT_DIR, 'mou792-sshd.log')); break; }
            catch (error) {
              if (!['EBUSY', 'EPERM'].includes(error.code)) throw error;
              if (attempt < 9) { await pause(250); continue; }
              const holders = logHolders(log);
              console.error('SSH_LOG_COPY_ERROR ' + JSON.stringify({ path: log, code: error.code,
                holders: holders.holders, unread: holders.unread }));
              break;
            }
          }
        }
      }
      const escaped = root.replaceAll("'", "''");
      const count = Number(command(powershell, ps(`@(Get-CimInstance Win32_Process -Filter "Name='ssh.exe' OR Name='sshd.exe'" | Where-Object { $_.CommandLine -like '*${escaped}*' }).Count`), env).trim());
      console.log('SSH_LIVE_CLEANUP ' + JSON.stringify({ ownedProcesses: count, daemonExited: !daemon }));
      if (count !== 0) {
        throw new Error('owned ssh process still running; fixture retained');
      }
      let retained;
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); }
      catch (error) {
        const sogou = path.join(home, 'AppData', 'LocalLow', 'SogouPY');
        const relative = error.path && path.relative(sogou, error.path);
        if (!['EBUSY', 'EPERM'].includes(error.code) || !relative || relative.startsWith('..') || path.isAbsolute(relative)) throw error;
        retained = error.path;
      }
      console.log('SSH_FIXTURE_STATUS ' + JSON.stringify({ retained }));
      if (!retained) assert.equal(fs.existsSync(root), false);
      assert.deepEqual(metadata(), before);
    } catch (error) {
      if (!failure) throw error;
      console.error('SSH_LIVE_CLEANUP_ERROR', error);
    }
  }
});
