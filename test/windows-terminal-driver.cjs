'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { app } = require('electron');
const TerminalService = require('../desktop/main/TerminalService');
const readWindowsProcesses = require('../kit/core/background/readWindowsProcesses');
const runWindowsStepsAsync = require('../kit/core/background/runWindowsStepsAsync');
const stopWindowsProcessIdentities = require('../kit/core/background/stopWindowsProcessIdentities');
const { describeProcesses } = require('./watchdog-live-fixture');
const prepareWindowsTerminalProfile = require('./windows-terminal-profile.cjs');
const { execFile } = require('node:child_process');
const config = JSON.parse(process.argv[2]);
const marker = config.marker;
const quote = value => `'${value.replace(/'/g, "''")}'`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stage = text => console.log(`STAGE ${new Date().toISOString()} ${text}`);
const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const query = script => new Promise((resolve, reject) => execFile(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 12000 },
(error, stdout) => error ? reject(error) : resolve(stdout.trim())));
async function marked() {
  const value = await query(`$ErrorActionPreference='Stop'; Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop; Import-Module CimCmdlets -ErrorAction Stop; $ids=@((Get-CimInstance Win32_Process) | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${marker}') -and $_.ProcessId -ne ${process.pid} } | ForEach-Object { [int]$_.ProcessId }); ConvertTo-Json -InputObject $ids -Compress`);
  return JSON.parse(value || '[]');
}
async function hosts(afterClose = false, allowExited = false) {
  const first = (await runWindowsStepsAsync(readWindowsProcesses([]))).filter(row => row.ppid === process.pid);
  const details = describeProcesses(first.map(row => row.pid)).filter(row => row.ppid === process.pid && /^(conhost|OpenConsole)\.exe$/i.test(row.name));
  const second = await runWindowsStepsAsync(readWindowsProcesses([]));
  return details.map(detail => {
    const original = first.find(row => row.pid === detail.pid);
    const current = second.find(row => row.pid === detail.pid && row.ppid === process.pid && row.birthTicks === original.birthTicks);
    if (!current && (afterClose || allowExited) && !second.some(row => row.pid === detail.pid)) {
      console.error('HOST_SNAPSHOT ' + JSON.stringify({ pid: detail.pid, state: 'exited-during-read' }));
      return afterClose ? null : { ...detail, birthTicks: original.birthTicks, exitedDuringRead: true };
    }
    if (!current) throw new Error('console host identity changed during snapshot');
    return { ...detail, birthTicks: original.birthTicks };
  }).filter(Boolean);
}
async function until(predicate, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return true; await sleep(100); }
  return false;
}

app.setPath('home', config.home);
app.setPath('userData', config.userData);
app.whenReady().then(async () => {
  const report = { scenario: config.scenario, home: app.getPath('home'), userData: app.getPath('userData'), errors: [], warnings: [] };
  const warn = console.warn;
  console.warn = (...args) => {
    const message = args.join(' ');
    report.warnings.push(message);
    warn(...args);
  };
  const contents = new EventEmitter();
  contents.mainFrame = {};
  contents.isDestroyed = () => false;
  const window = new EventEmitter();
  window.webContents = contents;
  window.isDestroyed = () => false;
  let data = '';
  let exitAt;
  const service = new TerminalService({ mainWindow: () => window, sendEvent: event => { if (event.type === 'data') data += event.data; if (event.type === 'exit') exitAt = Date.now(); }, homeDir: config.home,
    remoteTerminal: () => { throw new Error('unexpected remote terminal'); } });
  const event = { sender: contents, senderFrame: contents.mainFrame };
  let opened;
  let pty;
  let observedIds = [];
  let exitSnapshot;
  let orphanChild;
  let destroyed = false;
  const pendingSnapshots = [];
  const snapshot = async label => {
    const at = new Date().toISOString();
    try {
      const rows = (await runWindowsStepsAsync(readWindowsProcesses([]))).filter(row => observedIds.includes(row.pid));
      const details = describeProcesses(rows.map(row => row.pid));
      console.error('PROCESS_SNAPSHOT ' + JSON.stringify({ label, at, processes: observedIds.map(pid => {
        const row = rows.find(item => item.pid === pid);
        const detail = details.find(item => item.pid === pid);
        return { pid, present: !!row, ppid: row?.ppid ?? null, birthTicks: row?.birthTicks ?? null, name: detail?.name ?? null };
      }) }));
    } catch (error) { console.error('PROCESS_SNAPSHOT ' + JSON.stringify({ label, at, error: error.message })); }
  };
  try {
    report.profilePreflight = await prepareWindowsTerminalProfile(config.home, marker);
    report.hostsBefore = await hosts();
    stage('open-start');
    opened = service.open(event, { scope: 'device', cols: 80, rows: 24 });
    report.shell = opened.shell;
    pty = service.terminals.get(opened.id).pty;
    if (config.scenario === 'orphan') pty.onExit(() => {
      stage('shell-on-exit');
      exitSnapshot = snapshot('on-exit');
    });
    let closing;
    if (config.scenario === 'cold') {
      report.closedBeforeOutput = pty._isReady === false;
      if (!report.closedBeforeOutput) throw new Error('shell had already produced output');
      const snapshot = hosts(false, true);
      closing = service.close(event, opened.id);
      report.hostsOpened = await snapshot;
    } else report.hostsOpened = await hosts();
    const addedHosts = report.hostsOpened.filter(row => !report.hostsBefore.some(before => before.pid === row.pid && before.birthTicks === row.birthTicks));
    if (addedHosts.length !== 1) throw new Error(`expected one new console host, got ${addedHosts.length}`);
    report.terminalHost = addedHosts[0];
    if (config.scenario === 'cold') {
      const pid = pty.pid;
      await closing;
      const after = await runWindowsStepsAsync(readWindowsProcesses([]));
      if (after.some(row => row.pid === pid)) throw new Error('cold shell pid remained or was reused');
      report.remaining = await marked();
      report.hostsAfter = await hosts(true);
      report.terminalHostAfter = (await runWindowsStepsAsync(readWindowsProcesses([]))).find(row => row.pid === report.terminalHost.pid && row.birthTicks === report.terminalHost.birthTicks) || null;
      if (report.remaining.length || report.terminalHostAfter) throw new Error('cold terminal left a marked process or console host');
      return;
    }
    const shellDetails = describeProcesses([pty.pid]).find(row => row.pid === pty.pid);
    if (!shellDetails || /(?:^|\s)-NoProfile(?:\s|$)/i.test(shellDetails.command)) {
      throw new Error('shell command line missing or contains -NoProfile');
    }
    report.shellCommand = shellDetails.command;
    const ready = `READY_${marker}`;
    service.write(event, opened.id, `[Console]::WriteLine('${ready.slice(0, 8)}'+'${ready.slice(8)}')\r`);
    if (!await until(() => data.includes(ready), 30000)) throw new Error('terminal did not execute ready marker');
    report.profileLoaded = data.includes(`PROFILE_${marker}`);
    if (!report.profileLoaded) throw new Error('test profile output was not observed');
    stage('ready');
    if (config.scenario === 'exit') {
      const exitStarted = Date.now();
      service.write(event, opened.id, 'exit\r');
      if (!await until(() => !service.terminals.has(opened.id), 3000)) throw new Error('shell exit did not finish within 3 seconds');
      report.recordRemovedMs = Date.now() - exitStarted;
      report.exitEventMs = exitAt === undefined ? null : exitAt - exitStarted;
      if (report.recordRemovedMs > 3000 || report.exitEventMs === null || report.exitEventMs > 3000) throw new Error('shell exit or event exceeded 3 seconds');
      const started = Date.now();
      const gone = await until(async () => !(await runWindowsStepsAsync(readWindowsProcesses([]))).some(row => row.pid === report.terminalHost.pid && row.birthTicks === report.terminalHost.birthTicks), 15000);
      report.hostGoneMs = Date.now() - started;
      if (!gone || report.hostGoneMs > 15000) throw new Error('console host survived 15 seconds after shell exit');
      report.remaining = await marked();
      if (report.remaining.length) throw new Error('marked process survived shell exit');
      return;
    }
    if (config.scenario === 'ping') {
      const filename = `${marker}.txt`;
      fs.writeFileSync(path.join(config.home, filename), 'terminal fixture');
      const cmdletStart = Date.now();
      service.write(event, opened.id, `Get-ChildItem -LiteralPath ([IO.Path]::Combine($env:USERPROFILE,('${filename.slice(0, 8)}'+'${filename.slice(8)}')))\r`);
      if (!await until(() => data.includes(filename), 30000)) throw new Error('first Get-ChildItem did not print its file');
      report.firstCmdletSeconds = (Date.now() - cmdletStart) / 1000;
      stage(`first-cmdlet ${report.firstCmdletSeconds}`);
      service.write(event, opened.id, `& ${quote(config.ping)} -t 127.0.0.1\r`);
      if (!await until(async () => (await marked()).length > 0)) throw new Error('marked ping did not start');
      if (!await until(() => /TTL=/i.test(data), 15000)) throw new Error('ping did not print its first reply');
      observedIds = await marked();
      stage('ping-interrupt-write');
      service.write(event, opened.id, '\x03');
      const timers = [1000, 5000, 15000].map(ms => {
        const timer = setTimeout(() => pendingSnapshots.push(snapshot(`ping-${ms}ms`)), ms);
        timer.unref();
        return timer;
      });
      if (!await until(async () => (await marked()).length === 0, 15000)) throw new Error('marked ping survived interrupt');
      const interrupted = `BREAK_${marker}`;
      service.write(event, opened.id, `[Console]::WriteLine('${interrupted.slice(0, 8)}'+'${interrupted.slice(8)}')\r`);
      const returned = await until(() => data.includes(interrupted), 15000);
      if (!returned) console.error('PING_OUTPUT_TAIL ' + JSON.stringify(Buffer.from(data).subarray(-2048).toString('utf8')));
      for (const timer of timers) clearTimeout(timer);
      await Promise.all(pendingSnapshots);
      if (!returned) throw new Error('interrupt did not return to shell');
      if ((await marked()).length) throw new Error('marked ping survived interrupt');
      service.write(event, opened.id, `& ${quote(config.ping)} -t 127.0.0.1\r`);
      if (!await until(async () => (await marked()).length > 0)) throw new Error('second marked ping did not start');
    } else if (config.scenario === 'notepad') {
      const note = path.join(config.home, `${marker}.txt`);
      fs.writeFileSync(note, 'terminal fixture');
      service.write(event, opened.id, `$p=[Diagnostics.Process]::Start(${quote(path.join(process.env.SystemRoot, 'System32', 'notepad.exe'))},${quote(note)});[Console]::WriteLine('NOTE_'+'${marker}'+$p.Id)\r`);
      if (!await until(async () => (await marked()).length > 0, 25000)) throw new Error('marked notepad did not start');
      const before = await marked();
      report.notepadBefore = (await runWindowsStepsAsync(readWindowsProcesses([]))).filter(row => before.includes(row.pid));
      if (report.notepadBefore.length !== 1) throw new Error('notepad identity is ambiguous');
    } else {
      const command = config.scenario === 'orphan'
        ? `$start=[Diagnostics.ProcessStartInfo]::new();$start.FileName=${quote(config.node)};$start.Arguments=${quote(`"${config.program}" orphan-child ${marker} "${config.gate}"`)};$start.UseShellExecute=$false;[void][Diagnostics.Process]::Start($start);while(-not [IO.File]::Exists(${quote(config.gate)})){[Threading.Thread]::Sleep(50)};exit`
        : `& ${quote(config.node)} ${quote(config.program)} ${config.scenario} ${marker} ${quote(config.gate)}`;
      service.write(event, opened.id, `${command}\r`);
      if (!await until(async () => (await marked()).length >= (config.scenario === 'orphan' ? 1 : 2))) throw new Error('marked descendant did not start');
      if (config.scenario === 'orphan') {
        const ids = await marked();
        const rows = (await runWindowsStepsAsync(readWindowsProcesses([]))).filter(row => ids.includes(row.pid));
        const shellPid = service.terminals.get(opened.id).pty.pid;
        const child = rows.find(row => row.ppid === shellPid);
        if (!child) throw new Error('marked grandchild identity was not found');
        orphanChild = child;
        observedIds = [shellPid, ...ids, report.terminalHost.pid];
        stage('grandchild-started');
        const readyPath = config.gate + '.watch-ready';
        const watcher = query(`$ErrorActionPreference='Stop'; Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop; $s=[Diagnostics.Process]::GetProcessById(${shellPid}); $c=[Diagnostics.Process]::GetProcessById(${child.pid}); [void]$s.Handle; [void]$c.Handle; [IO.File]::WriteAllText(${quote(readyPath)},'ready'); $exited=$s.WaitForExit(15000); $at=[DateTime]::UtcNow.ToString('o'); [pscustomobject]@{shellExited=$exited;grandchildAlive=(-not $c.HasExited);shellExitObservedAt=$at} | ConvertTo-Json -Compress`);
        if (!await until(() => fs.existsSync(readyPath), 10000)) throw new Error('orphan watcher did not start');
        await snapshot('before-shell-exit');
        fs.writeFileSync(config.gate, 'exit');
        report.orphanPrecondition = JSON.parse(await watcher);
        stage('shell-exit-observed');
        if (!report.orphanPrecondition.shellExited || !report.orphanPrecondition.grandchildAlive) {
          throw new Error('grandchild was not observed alive after shell exit');
        }
        const tickStart = data.length;
        await sleep(5000);
        report.ticksAfterShellExit = data.slice(tickStart).split(`TICK_${marker}`).length - 1;
        report.terminalRetained = service.terminals.has(opened.id);
        const afterWait = await runWindowsStepsAsync(readWindowsProcesses([]));
        report.orphanAliveAfterWait = afterWait.some(row => row.pid === orphanChild.pid && row.birthTicks === orphanChild.birthTicks);
        if (!report.terminalRetained || !report.orphanAliveAfterWait) throw new Error('terminal or orphan did not remain after shell exit');
        const started = Date.now();
        let timer;
        try {
          await Promise.race([service.destroy(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('destroy exceeded 30 seconds')), 30000); })]);
          destroyed = true;
        } finally { clearTimeout(timer); }
        report.destroyMs = Date.now() - started;
        const hostStarted = Date.now();
        const gone = await until(async () => {
          const rows = await runWindowsStepsAsync(readWindowsProcesses([]));
          return !rows.some(row => (row.pid === orphanChild.pid && row.birthTicks === orphanChild.birthTicks)
            || (row.pid === report.terminalHost.pid && row.birthTicks === report.terminalHost.birthTicks));
        }, 15000);
        report.hostGoneMs = Date.now() - hostStarted;
        report.hostAndOrphanGone = gone && report.hostGoneMs <= 15000;
        report.remaining = await marked();
        if (!report.hostAndOrphanGone || report.remaining.length) {
          const agent = pty._agent;
          report.pipes = { inputDestroyed: agent.inSocket.destroyed, outputDestroyed: agent.outSocket.destroyed,
            inputClosed: agent.inSocket.closed, outputClosed: agent.outSocket.closed };
          throw new Error('orphan or console host survived 15 seconds after destroy');
        }
        return;
      }
    }
    stage('marked-started');
    if (service.terminals.has(opened.id)) await service.close(event, opened.id);
    stage('closed');
    report.remaining = await marked();
    report.hostsAfter = await hosts(true);
    report.terminalHostAfter = (await runWindowsStepsAsync(readWindowsProcesses([]))).find(row => row.pid === report.terminalHost.pid && row.birthTicks === report.terminalHost.birthTicks) || null;
    if (config.scenario === 'notepad') {
      const rows = await runWindowsStepsAsync(readWindowsProcesses([]));
      report.notepadSurvived = report.notepadBefore.every(before => rows.some(row => row.pid === before.pid && row.birthTicks === before.birthTicks));
      if (!report.notepadSurvived) throw new Error('terminal close stopped notepad');
      const failure = await stopWindowsProcessIdentities(report.notepadBefore);
      if (failure.trim()) throw new Error('fixture could not stop its notepad');
      if (!await until(async () => (await marked()).length === 0, 10000)) throw new Error('fixture notepad remained after cleanup');
      report.remaining = [];
    } else if (report.remaining.length) throw new Error('marked process survived terminal close');
    if (report.terminalHostAfter) throw new Error('terminal console host survived close');
  } catch (error) {
    report.errors.push(error.message);
    if (config.scenario === 'orphan' && pty) {
      const agent = pty._agent;
      report.pipes = { inputDestroyed: agent.inSocket.destroyed, outputDestroyed: agent.outSocket.destroyed,
        inputClosed: agent.inSocket.closed, outputClosed: agent.outSocket.closed };
    }
    console.error('TERMINAL_OUTPUT_TAIL ' + JSON.stringify(data.slice(-2000)));
  }
  finally {
    if (!destroyed) await service.destroy();
    if (config.scenario === 'orphan' && observedIds.length) {
      if (exitSnapshot) await exitSnapshot;
      await snapshot('after-cleanup');
    }
    const cleanupStarted = Date.now();
    const remaining = await marked().catch(() => []);
    if (remaining.length) {
      const rows = await runWindowsStepsAsync(readWindowsProcesses([]));
      const found = rows.filter(row => remaining.includes(row.pid) && row.birthMs < cleanupStarted);
      report.fixtureCleanup = await stopWindowsProcessIdentities(found);
    }
    console.log('REPORT ' + JSON.stringify(report));
    app.quit();
  }
}).catch(error => { console.error('DRIVER_ERROR ' + error.message); app.exit(1); });
