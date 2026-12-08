const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SERVER_CLI = path.join(ROOT, 'bin', 'mousecrew-server.js');
const { failureFile } = require('../src/lib/start-failure');
// 和 desktop/main/ServerProcess.js 的 SHUTDOWN_GRACE_MS 一样长：App 那头答应收尾以后等多久。
const SHUTDOWN_GRACE_MS = 10_000;
const { requestShutdown } = require('../src/lib/shutdown-request');

function cleanEnv(home, extra = {}) {
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    LANG: 'en_US.UTF-8',
  };
  if (process.platform === 'win32') {
    env.USERPROFILE = home;
    env.APPDATA = path.join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
    env.TEMP = process.env.TEMP || env.TMPDIR;
    env.TMP = process.env.TMP || env.TMPDIR;
    for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS']) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  return { ...env, ...extra };
}

const tempRoots = new Set();
const liveServers = new Set();

test.after(async () => {
  const failures = [];
  for (const server of [...liveServers]) {
    try {
      await server.stop();
    } catch (error) {
      failures.push(`收尾停后台 pid=${server.child.pid} 时出错：${error.message}`);
    }
  }
  liveServers.clear();
  for (const root of tempRoots) {
    try {
      removeTempRoot(root);
    } catch (error) {
      failures.push(error.message);
    }
  }
  tempRoots.clear();
  if (failures.length) throw new Error(failures.join('\n'));
});

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-server-cli-'));
  tempRoots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  return { root, home };
}

// node:test 一格结束（正常结束或超时取消）以后 t.signal 就置上；这时再登记的 t.after 永远不跑，
// 测试函数体却会接着往下走。格还在跑就照常登记收尾；已经结束就当场收掉再抛出，后起的后台不留着吊住测试进程。
async function closeWithTest(t, close) {
  if (!t.signal?.aborted) {
    t.after(close);
    return;
  }
  await close();
  throw new Error('这一格已经结束（超时或被取消），刚起的后台当场关掉', { cause: t.signal.reason });
}

function alivePid(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function recordedChildrenUnder(root) {
  const holders = [];
  let names = [];
  try { names = fs.readdirSync(root); } catch { names = []; }
  for (const name of names) {
    if (!name.endsWith('.child.json')) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
      if (Number.isInteger(record.pid) && alivePid(record.pid)) holders.push(`${record.pid} exe（${name}）`);
      if (Number.isInteger(record.nodePid) && alivePid(record.nodePid)) {
        holders.push(`${record.nodePid} node（命令行里带着这个目录，${record.pid} 的 exe 拉起来的）`);
      }
    } catch { continue; }
  }
  return { holders, names };
}

function commandLineHoldersUnder(root) {
  if (process.platform === 'win32') {
    const script = "$tag=[Console]::In.ReadToEnd();Get-CimInstance Win32_Process | Where-Object {$_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($tag)} | ForEach-Object {\"$($_.ProcessId) $($_.Name) $($_.CommandLine)\"}";
    const result = runPowershell(script, root);
    if (result.error) return { found: [], problem: `powershell 起不来：${result.error.code || result.error.message}` };
    if (result.status !== 0) return { found: [], problem: `powershell 退出码 ${result.status}：${tail(result.stderr || '', 300)}` };
    return { found: result.stdout.split('\n').map(line => line.trim()).filter(Boolean), problem: null };
  }
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)); } catch { pids = []; }
  if (pids.length) {
    const found = [];
    for (const pid of pids) {
      let command = '';
      try { command = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' '); } catch { continue; }
      if (command.includes(root)) found.push(`${pid} ${command}`);
    }
    return { found, problem: null };
  }
  try {
    const output = spawnSync('ps', ['-e', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 8_000, maxBuffer: 1024 * 1024 });
    if (output.error) return { found: [], problem: `ps 起不来：${output.error.code || output.error.message}` };
    if (output.status !== 0) return { found: [], problem: `ps 退出码 ${output.status}：${tail(output.stderr || '', 300)}` };
    return {
      found: (output.stdout || '').split('\n').map(line => line.trim()).filter(line => line.includes(root)),
      problem: null,
    };
  } catch (error) {
    return { found: [], problem: `ps 起不来：${error.code || error.message}` };
  }
}

function processesUnder(root) {
  const { holders, names } = recordedChildrenUnder(root);
  if (process.platform === 'win32') return { holders, names, problem: null };
  const wider = commandLineHoldersUnder(root);
  return { holders: [...holders, ...wider.found], names, problem: wider.problem };
}

function holdersUnder(root) {
  const cheap = processesUnder(root);
  if (process.platform !== 'win32') return cheap;
  const wider = commandLineHoldersUnder(root);
  return { holders: [...cheap.holders, ...wider.found], names: cheap.names, problem: wider.problem };
}

const QUIET_TIMEOUT_MS = 10_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitForQuiet(root, timeoutMs = QUIET_TIMEOUT_MS) {
  const started = Date.now();
  for (;;) {
    const listed = processesUnder(root);
    const waitedMs = Date.now() - started;
    if (listed.problem || !listed.holders.length || waitedMs >= timeoutMs) return { ...listed, waitedMs };
    sleepSync(100);
  }
}

function remainingNames(root) {
  try { return fs.readdirSync(root).slice(0, 20); } catch { return []; }
}

function powershellExe() {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function runPowershell(script, input, timeoutMs = 8_000) {
  const prepared = `Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop\nImport-Module CimCmdlets -ErrorAction Stop\n${script}`;
  return spawnSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(prepared, 'utf16le').toString('base64')], {
    input, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024,
  });
}

function busyProbeUnder(root) {
  const probeStarted = Date.now();
  const probe = { resources: process.getActiveResourcesInfo(), rows: [] };
  try {
    const startedAt = Date.now() - Math.round(process.uptime() * 1000);
    const script = [
      '$lines = [Console]::In.ReadToEnd().Trim() -split "\\s+"',
      '$cut = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$lines[0]).LocalDateTime',
      '$testPid = [int]$lines[1]',
      '$rows = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CreationDate -ge $cut })',
      '$byPid = @{}',
      'foreach ($r in $rows) { $byPid[[int]$r.ProcessId] = $true }',
      'foreach ($r in $rows) {',
      '  $cl = if ($r.CommandLine) { ($r.CommandLine -replace "`r", " ") -replace "`n", " " } else { "" }',
      '  $cur = [int]$r.ParentProcessId; $guard = 0; $self = "0"',
      '  while ($cur -and $guard -lt 20) {',
      '    if ($cur -eq $testPid) { $self = "1"; break }',
      '    if (-not $byPid.ContainsKey($cur)) { break }',
      '    $parent = $rows | Where-Object { [int]$_.ProcessId -eq $cur } | Select-Object -First 1',
      '    if (-not $parent) { break }',
      '    $cur = [int]$parent.ParentProcessId; $guard++',
      '  }',
      '  [Console]::WriteLine(("P`t{0}`t{1}`t{2}`t{3}`t{4}`t{5}" -f [int]$r.ProcessId, [int]$r.ParentProcessId, $r.Name, $r.CreationDate.ToString("HH:mm:ss.fff"), $self, $cl))',
      '}',
    ].join('\n');
    const result = runPowershell(script, `${startedAt}\n${process.pid}`, 15_000);
    if (result.error) probe.problem = `powershell 起不来或超时（15 秒）：${result.error.code || result.error.message}`;
    else if (result.status !== 0) probe.problem = `powershell 退出码 ${result.status}：${tail(result.stderr || '', 300)}`;
    else {
      probe.rows = result.stdout.split('\n').map(line => line.trimEnd()).filter(line => line.startsWith('P\t')).map(line => {
        const [, pid, ppid, name, started, self, ...rest] = line.split('\t');
        return { pid: Number(pid), ppid: Number(ppid), name, started, self: self === '1', cmd: rest.join('\t') };
      });
    }
  } catch (error) {
    probe.problem = `列进程表出错：${error.code || error.message}`;
  }
  probe.listedMs = Date.now() - probeStarted;
  return probe;
}


function suspectsIn(rows, root, recordedPids = []) {
  const pids = new Set(rows.map(row => row.pid));
  const wanted = new Set(recordedPids);
  const recorded = rows.filter(row => wanted.has(row.pid));
  const cmdlines = rows.filter(row => row.cmd && row.cmd.includes(root));
  const orphans = rows.filter(row => !row.cmd && row.ppid && !pids.has(row.ppid));
  const orphanPids = new Set(orphans.map(row => row.pid));
  const orphanConhosts = rows.filter(row => row.name && row.name.toLowerCase() === 'conhost.exe' && orphanPids.has(row.ppid) && !orphans.includes(row));
  const seen = new Set();
  const suspects = [];
  for (const row of [...recorded, ...cmdlines, ...orphans, ...orphanConhosts]) {
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    suspects.push(row);
  }
  return suspects;
}

function describeRow(row) {
  const parts = [`pid=${row.pid}`, `ppid=${row.ppid}`, row.name, `起于 ${row.started}`];
  if (row.self) parts.push('测试进程的子孙');
  parts.push(row.cmd ? `cmd=${row.cmd}` : '（命令行读不出——垂死或初生）');
  return parts.join(' ');
}

function waitForReaped(pids, timeoutMs = 15_000) {
  const started = Date.now();
  const remaining = () => timeoutMs - (Date.now() - started);
  let survivors = pids;
  while (survivors.length) {
    const budget = remaining();
    if (budget <= 0) break;
    const script = `$want=@(${pids.join(',')});Get-CimInstance Win32_Process | Where-Object { $want -contains $_.ProcessId } | ForEach-Object { "$($_.ProcessId)\t$($_.ParentProcessId)\t$($_.Name)" }`;
    const result = runPowershell(script, '', budget);
    if (!result.error && result.status === 0) {
      const inTable = new Set(result.stdout.split('\n').map(line => Number(line.trim().split('\t')[0])).filter(Boolean));
      survivors = survivors.filter(pid => inTable.has(pid));
      if (!survivors.length) return { reaped: true, waitedMs: Date.now() - started };
    }
    sleepSync(Math.min(900, Math.max(0, remaining())));
  }
  return { reaped: survivors.length === 0, survivors, waitedMs: Date.now() - started };
}

function recordedPidsUnder(root) {
  const pids = [];
  let names = [];
  try { names = fs.readdirSync(root); } catch { return pids; }
  for (const name of names) {
    if (!name.endsWith('.child.json')) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
      if (Number.isInteger(record.pid)) pids.push(record.pid);
      if (Number.isInteger(record.nodePid)) pids.push(record.nodePid);
    } catch { continue; }
  }
  return pids;
}

function removeTempRoot(root) {
  const quiet = waitForQuiet(root);
  if (quiet.problem || quiet.holders.length) {
    const listed = holdersUnder(root);
    const who = listed.holders.join(' / ') || quiet.holders.join(' / ') || '没有';
    const why = listed.problem || quiet.problem;
    const state = quiet.problem ? '查不出里面还有没有进程在跑' : `等了 ${quiet.waitedMs}ms 还没退干净`;
    throw new Error(`删临时目录 ${root} 之前${state} [${who}]${why ? `；列不出：${why}` : ''}；`
      + `根里剩 [${remainingNames(root).join(',') || '空'}]；没有删`);
  }
  const recorded = process.platform === 'win32' ? recordedPidsUnder(root) : [];
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    return;
  } catch (error) {
    let reaping = null;
    if (process.platform === 'win32' && error.code === 'EBUSY') {
      const probe = busyProbeUnder(root);
      const suspects = probe.rows.length ? suspectsIn(probe.rows, root, recorded) : [];
      if (suspects.length) reaping = waitForReaped(suspects.map(row => row.pid));
      {
        try {
          fs.rmSync(root, { recursive: true, force: true });
          const listedPart = probe.problem ? `列表花了 ${(probe.listedMs / 1000).toFixed(1)} 秒没列成（${probe.problem}）` : `列表花了 ${(probe.listedMs / 1000).toFixed(1)} 秒`;
          const waited = reaping
            ? `${listedPart}，等了 ${(reaping.waitedMs / 1000).toFixed(1)} 秒（嫌疑犯：${suspects.map(describeRow).join(' / ')}${reaping.reaped ? '' : `，${reaping.survivors.join(',')} 还在表里`}）`
            : probe.problem ? `${listedPart}，认不出嫌疑犯，没等谁` : `${listedPart}，嫌疑犯名单空的（列表时拿着的已经不在了），没等谁`;
          process.stderr.write(`删临时目录 ${root} 先撞 EBUSY，${waited}，重删成功\n`);
          return;
        } catch (again) {
          error = again;
        }
      }
      var probeRows = probe.rows, probeProblem = probe.problem, probeResources = probe.resources, probeSuspects = suspects;
    }
    const late = holdersUnder(root);
    const lines = [`删临时目录 ${root} 时 ${error.code || error.message}；根里剩 [${late.names.join(',') || '空'}]；`
      + `命令行里还带着这个目录的进程（只查了命令行，拿它当工作目录的进程这里看不见）`
      + ` [${late.holders.join(' / ') || '没有'}]`];
    if (late.problem) lines.push(`列不出：${late.problem}`);
    if (probeResources) {
      lines.push(`测试进程自己还开着的资源：${(probeResources || []).join(', ') || '没有'}`);
      if (probeProblem) lines.push(`撞车那一刻的进程表列不出：${probeProblem}`);
      else {
        lines.push(`撞车那一刻的嫌疑犯（.child.json 记的 + 命令行带目录的 + 测试后起的孤儿）：`
          + `${(probeSuspects || []).map(describeRow).join(' / ') || '没有'}`);
      if (!probeSuspects || !probeSuspects.length) {
        lines.push(`进程表里测试开始以后起的进程（pid=${process.pid} 是这个测试进程，子孙照标）：`
          + `${(probeRows || []).map(describeRow).join(' / ') || '没有'}`);
      }
        if (reaping) {
          lines.push(reaping.reaped
            ? `嫌疑犯等了 ${(reaping.waitedMs / 1000).toFixed(1)} 秒都从进程表消失了，重删还是撞——拿着目录的不在嫌疑犯里`
            : `等了 ${(reaping.waitedMs / 1000).toFixed(1)} 秒还没死透的：${(reaping.survivors || []).join(', ')}`);
        }
      }
    }
    throw new Error(lines.join('；'), { cause: error });
  }
}

function collect(child) {
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => child.on('close', (code, signal) => (
    resolve({ code, signal, stdout, stderr })
  )));
  return { closed, output: () => ({ stdout, stderr }) };
}

// 到点还没起来，把「等了多久、到墙时它是什么状态、它自己说了什么」一次带全：进程还活着＝
// 只是慢（或者卡在某一步）、已经退出＝起挂了。少了这几样，红的时候只剩一句 did not
// become ready，分不出是慢、是挂、还是被人挡着。
function notReady({ child, output, timeoutMs, describe }) {
  const text = output ? output() : { stdout: '', stderr: '' };
  const state = isExited(child)
    ? `进程已经退出（code ${child.exitCode ?? child.signalCode}）`
    : '进程还活着，只是没就绪';
  const lines = [`server did not become ready：等了 ${(timeoutMs / 1000).toFixed(1)} 秒到墙，pid=${child.pid}，${state}`];
  if (describe) lines.push(...describe());
  lines.push(`stdout: ${tail(text.stdout)}`);
  lines.push(`stderr: ${tail(text.stderr)}`);
  return new Error(lines.join('\n'));
}

// Windows 测试机上六份真起后台的测试同时跑，后台要 2.9～11.1 秒才写出 server.json。
// 所以墙放到 30 秒：比最慢的一次还宽两倍多，真卡住照样撞墙；红的时候再往下看 15 秒，
// 最坏 45 秒报出来，离 90 秒的整份墙还有一段。
const READY_WALL_MS = 30_000;
const WALL_OBSERVE_MS = 15_000;

// 等一份后台就绪。到墙照样判红（墙不放宽），但先别急着报：再看到墙以后最多 observeMs。
// 红的时候写清是「第 X 秒才就绪」还是「一直没就绪」，下一轮才不用再猜。
// tolerateExit：子进程自己退了不算错——有的测试等的就是它退（比如默认端口被占那条）。
// signal：这一格被取消（超时）就不再等，免得取消以后还在后台轮询、拖着测试进程不退。
async function waitForStartup(predicate, child, output, options = {}) {
  const { timeoutMs = READY_WALL_MS, observeMs = WALL_OBSERVE_MS, describe, tolerateExit = false, signal } = options;
  const startedWaitingAt = Date.now();
  const wallAt = startedWaitingAt + timeoutMs;
  const more = () => (describe ? describe() : []);
  for (;;) {
    signal?.throwIfAborted();
    // 成功出口只有两个，都要卡在墙内：墙外才就绪、墙外才退出，都算超时、照旧判红。
    // 计时放在读状态之后：predicate 自己可能读了很久（读盘、连端口），先计时会把这段算没。
    if (predicate()) {
      const waitedMs = Date.now() - startedWaitingAt;
      if (waitedMs <= timeoutMs) return waitedMs;
      throw notReady({
        child, output, timeoutMs,
        describe: () => [
          `到墙以后又看了 ${((waitedMs - timeoutMs) / 1000).toFixed(1)} 秒：第 ${(waitedMs / 1000).toFixed(1)} 秒才就绪（只是慢，不是起不来）`,
          ...more(),
        ],
      });
    }
    if (child.exitCode !== null) {
      const code = child.exitCode ?? child.signalCode;
      const waitedMs = Date.now() - startedWaitingAt;
      if (tolerateExit && waitedMs <= timeoutMs) return null;
      throw notReady({
        child, output, timeoutMs,
        describe: () => [
          tolerateExit
            ? `到墙以后又看了 ${((waitedMs - timeoutMs) / 1000).toFixed(1)} 秒，第 ${(waitedMs / 1000).toFixed(1)} 秒才退出（${code}）——退得太晚，不算「它当场拒了」`
            : `等到第 ${(waitedMs / 1000).toFixed(1)} 秒它自己退出了（${code}）`,
          ...more(),
        ],
      });
    }
    if (Date.now() >= wallAt + observeMs) {
      throw notReady({
        child, output, timeoutMs,
        describe: () => [
          `到墙以后又看了 ${(observeMs / 1000).toFixed(1)} 秒，一直没就绪（不是慢，是卡住或者被人挡着）`,
          ...more(),
        ],
      });
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function waitFor(predicate, child, output, timeoutMs = 8000, describe) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (child.exitCode !== null) {
      const text = output();
      throw new Error(`server exited ${child.exitCode}\nstdout: ${tail(text.stdout)}\nstderr: ${tail(text.stderr)}`);
    }
    if (Date.now() >= deadline) throw notReady({ child, output, timeoutMs, describe });
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

// 起不来的那一下，把它自己留下的话也捎上：运行时记录写没写、启动失败记录说了什么、后台日志最后几行。
function startupContext(dataDir) {
  const lines = [`data-dir: ${dataDir}`];
  try {
    lines.push(`server.json: ${tail(fs.readFileSync(path.join(dataDir, 'server.json'), 'utf8'), 200)}`);
  } catch {
    lines.push('server.json: 还没写');
  }
  try {
    const record = JSON.parse(fs.readFileSync(failureFile(dataDir), 'utf8'));
    lines.push(`last-start-failure: ${tail(String(record.message || ''), 300)}`);
  } catch {
    lines.push('last-start-failure: 没有');
  }
  try {
    const log = fs.readFileSync(path.join(dataDir, 'data', 'server-log.jsonl'), 'utf8').trim().split('\n');
    lines.push(`server-log.jsonl 最后 3 行: ${tail(log.slice(-3).join('\n'), 300)}`);
  } catch {
    lines.push('server-log.jsonl: 还没写');
  }
  return lines;
}

async function startServer(t, home, dataDir, extraEnv = {}) {
  const args = [SERVER_CLI, 'run'];
  if (dataDir !== null) args.push('--data-dir', dataDir);
  const runtimeDir = dataDir === null ? path.join(home, '.config', 'mousecrew') : dataDir;
  const configFile = path.join(runtimeDir, 'config.json');
  if (!fs.existsSync(configFile)) {
    writeConfig(runtimeDir, { host: '127.0.0.1', port: 0, tokenFile: path.join(runtimeDir, 'auth.json') });
  }
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: cleanEnv(home, extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const observed = collect(child);
  let stopped = false;
  async function stop() {
    liveServers.delete(server);
    if (stopped || child.exitCode !== null) return observed.closed;
    stopped = true;
    await endServer(child, server.runtime);
    return observed.closed;
  }
  const server = { child, runtime: null, stop, ...observed };
  // node:test 在一格超时的那一刻就跑它的 after 钩子，之后再登记的 after 永远不会跑；
  // 等就绪的墙比单格限时长，所以起完就登记，这一格被取消时还没就绪的后台也有人关。
  liveServers.add(server);
  await closeWithTest(t, stop);
  const runtimeFile = path.join(runtimeDir, 'server.json');
  const readyMs = await waitForStartup(() => {
    try { return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).pid === child.pid; } catch { return false; }
  }, child, observed.output, { describe: () => startupContext(runtimeDir), signal: t.signal });
  server.runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
  if (typeof t.diagnostic === 'function') t.diagnostic(`server ready in ${readyMs}ms (pid=${server.runtime.pid}, port=${server.runtime.port})`);
  return server;
}

// 停一份后台。Windows 上 SIGTERM 是直接结束、收尾一行都不跑：先请它自己收尾（门在
// src/lib/shutdown-request.js）；答了 202 就等它收完，和 App 答了 202 后等的一样长，到点
// 还没退就直接结束（⛔ 不挂在题目的限时上）；答不上（还没起来 / 已经收完了在关连接）就
// 照旧发信号。Mac / Linux 一个字不变，还是信号。
async function endServer(child, runtime) {
  if (isExited(child)) return;
  if (process.platform !== 'win32' || !(runtime && await askedToStop(runtime))) {
    if (!isExited(child)) child.kill('SIGTERM');
    return;
  }
  if (await waitForExit(child, SHUTDOWN_GRACE_MS)) return;
  killTree(child);
}

// 等它退：先看现场再看事件。等请求那几秒里它可能已经退过、exit 也发过了，那一下没人接着，
// ⛔ 再把监听器挂上去干等（等不到就变成 10 秒后拿旧号去结束，Windows 上进程号会复用）。
function waitForExit(child, timeoutMs) {
  if (isExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => { clearTimeout(timer); resolve(true); });
  });
}

// 已经退了的 child ⛔ 再按号去收（Windows 上进程号最短 4.8 秒就会发给别的进程）。
function isExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

// 叫得动才叫：临时目录已经被删掉的收尾（Node 的 after 钩子先跑了删目录）读不到令牌，
// 就当它答不上，照旧发信号——这里 ⛔ 抛出去，不然一条收尾的失败会把整份测试判红。
async function askedToStop(runtime) {
  try {
    const token = JSON.parse(fs.readFileSync(runtime.tokenFile, 'utf8')).token;
    return await requestShutdown({ baseUrl: `http://127.0.0.1:${runtime.port}`, token });
  } catch {
    return false;
  }
}

function tail(text, limit = 600) {
  const trimmed = text.trim();
  return trimmed.length > limit ? `…${trimmed.slice(-limit)}` : trimmed;
}

// Mac / Linux 上按父子关系找它的后代：杀掉它以后后代会被过继走，就再也找不到了，所以先列再杀。
function descendants(pid) {
  const listed = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  if (listed.error) return { failure: `列不出它的后代（ps 起不来：${listed.error.code || listed.error.message}）` };
  if (listed.status !== 0) return { failure: `列不出它的后代（ps 退出码 ${listed.status}）` };
  const children = new Map();
  for (const line of listed.stdout.split('\n')) {
    const [own, parent] = line.trim().split(/\s+/).map(Number);
    if (!own) continue;
    children.set(parent, [...(children.get(parent) || []), own]);
  }
  const found = [];
  for (let queue = [pid]; queue.length;) {
    for (const next of children.get(queue.shift()) || []) { found.push(next); queue.push(next); }
  }
  return { pids: found };
}

// process.kill 只杀自己那个进程：Mac / Linux 连同先列出来的后代一起杀，Windows 只有 taskkill /T /F 收得干净。
// 收不掉时把原因带回去：到点报错要能说清是「谁不肯退」还是「收不动」。
function killTree(child) {
  if (process.platform !== 'win32') {
    const below = descendants(child.pid);
    const failures = below.failure ? [below.failure] : [];
    try {
      if (!child.kill('SIGKILL')) failures.push('kill 没有送到（进程已经不在了）');
    } catch (error) {
      failures.push(`kill 失败：${error.message}`);
    }
    for (const pid of below.pids || []) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') failures.push(`后代 ${pid} 没杀掉（${error.code || error.message}）`);
      }
    }
    return failures.length ? failures.join('；') : null;
  }
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  const result = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  if (result.error) return `taskkill 起不来：${result.error.message}`;
  if (result.status !== 0) return `taskkill 退出码 ${result.status}`;
  return null;
}

// 等它自己退出，但不无限等：到点先收掉整棵树，再带着「哪条命令、等了几秒、收到了什么」报错。
// 已经退了的进程 ⛔ 再按号去收（Windows 上进程号最短 4.8 秒就会发给别的进程）。
// 收完就要结账：管道 close 可能永远不来（POSIX 父进程被杀、它的 stdout/stderr 还被别的进程握着），
// 那种情况下等着 close 就是无限等，所以到点直接按失败结，快照那一该的输出当证据。
async function runToExit(home, args, extraEnv = {}, timeoutMs = 20_000, { entry = SERVER_CLI, cwd = ROOT } = {}) {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd,
    env: cleanEnv(home, extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const observed = collect(child);
  const command = [path.relative(ROOT, entry).split(path.sep).join('/'), ...args].join(' ');
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const settle = (done, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(value);
    };
    timer = setTimeout(() => {
      if (settled) return;
      const seconds = (timeoutMs / 1000).toFixed(timeoutMs % 1000 === 0 ? 0 : 1);
      const text = observed.output();
      let why;
      if (isExited(child)) {
        why = `${command} 已经退出，等了 ${seconds} 秒它的输出管道还没关（被别的进程接着握着）`;
      } else {
        const killFailure = killTree(child);
        why = killFailure
          ? `${command} 等了 ${seconds} 秒还没退出，没收齐它的进程树：${killFailure}`
          : `${command} 等了 ${seconds} 秒还没退出，已收掉它的进程树`;
      }
      settle(reject, new Error(`${why}\nstdout: ${tail(text.stdout)}\nstderr: ${tail(text.stderr)}`));
    }, timeoutMs);
    observed.closed.then((result) => settle(resolve, result));
  });
}

function writeConfig(dataDir, config) {
  fs.mkdirSync(dataDir, { recursive: true });
  const text = `${JSON.stringify(config, null, 2)}\n`;
  fs.writeFileSync(path.join(dataDir, 'config.json'), text);
  return text;
}

module.exports = { cleanEnv, temporaryRoot, closeWithTest, removeTempRoot, waitForQuiet, remainingNames, holdersUnder, processesUnder, collect, waitFor, waitForStartup, notReady, startupContext, startServer, endServer, runToExit, writeConfig };
