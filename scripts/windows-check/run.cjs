const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { root, phases, laneName, lanePhases, testShard, githubShards, plan } = require('./plan.cjs');
const summarizeTests = require('./summarize-tests.cjs');
const summarizeLane = require('./summarize-lane.cjs');

async function execute(command, environment, directory, label) {
  const startedAt = new Date().toISOString();
  const stdout = fs.openSync(path.join(directory, `${label}.stdout.log`), 'w');
  const stderr = fs.openSync(path.join(directory, `${label}.stderr.log`), 'w');
  const child = spawn(command.command, command.args, { cwd: command.cwd, env: environment, windowsHide: true, stdio: ['ignore', stdout, stderr] });
  const result = { ...command, startedAt, pid: child.pid, timedOut: false };
  const timer = setTimeout(() => {
    result.timedOut = true;
    try {
      result.cleanup = execFileSync(path.join(process.env.SystemRoot, 'System32/taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { encoding: 'utf8', timeout: 15000 });
    } catch (error) { result.cleanupError = error.message; }
  }, command.seconds * 1000);
  child.once('error', error => { result.error = error.stack; });
  await new Promise(resolve => child.once('close', (code, signal) => { result.exitCode = code; result.signal = signal; resolve(); }));
  clearTimeout(timer);
  fs.closeSync(stdout);
  fs.closeSync(stderr);
  result.finishedAt = new Date().toISOString();
  console.log(`${label}: exit=${result.exitCode} timeout=${result.timedOut}`);
  console.log(fs.readFileSync(path.join(directory, `${label}.stdout.log`), 'utf8'));
  console.error(fs.readFileSync(path.join(directory, `${label}.stderr.log`), 'utf8'));
  return result;
}

function printWithoutRunning(phase, lane, output) {
  if (process.argv.includes('--plan')) {
    console.log(JSON.stringify({ lane, phases: lanePhases(lane).map(name => ({ phase: name, ...plan(name, path.join(output, name)) })) }, null, 2));
    return true;
  }
  if (phase !== 'shards') return false;
  const total = githubShards();
  const lines = `count=${total}\nlist=${JSON.stringify(Array.from({ length: total }, (_, index) => index + 1))}\n`;
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines);
  process.stdout.write(lines);
  return true;
}

async function main() {
  const phase = process.argv[2];
  const lane = laneName();
  const output = path.join(process.env.RUNNER_TEMP || root, 'windows-check-results');
  const directory = path.join(output, phase || 'invalid');
  if (printWithoutRunning(phase, lane, output)) return;
  if (process.platform !== 'win32' || process.arch !== 'x64' || (process.env.GITHUB_ACTIONS !== 'true' && process.env.WINDOWS_CHECK_LOCAL !== 'true')) throw new Error('Execution requires GitHub or explicitly enabled local Windows x64; use --plan elsewhere');
  if (phase === 'summary') {
    const summary = summarizeLane({ lane, allPhases: phases, executed: lanePhases(lane), output, directory, argv: process.argv });
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.markdown}\n`);
    console.log(summary.markdown);
    process.exitCode = summary.ok ? 0 : 1;
    return;
  }
  if (!phases.includes(phase)) throw new Error(`Unknown phase: ${phase}`);
  fs.mkdirSync(directory, { recursive: true });
  const home = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), `mousecrew-${phase}-`));
  const environment = { CI: 'true', GITHUB_ACTIONS: 'true', LANG: 'en_US.UTF-8', FORCE_COLOR: '0', PYTHON_MANAGER_AUTOMATIC_INSTALL: '0' };
  for (const name of ['Path', 'PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ELECTRON_MIRROR',
    ...(['install-root', 'install-desktop'].includes(phase) ? ['electron_config_cache', 'npm_config_cache'] : [])]) {
    if (process.env[name]) environment[name] = process.env[name];
  }
  Object.assign(environment, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'), TEMP: path.join(home, 'tmp'), TMP: path.join(home, 'tmp'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), PI_CODING_AGENT_DIR: path.join(home, '.pi'), CHECK_HOME: home, CHECK_RESULT_DIR: directory });
  let result = { phase, lane, ok: false, node: process.version, architecture: process.arch, home };
  try {
    const prepareHome = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
  $self = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $info = [IO.DirectoryInfo]::new($env:CHECK_HOME)
  $old = $info.GetAccessControl()
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($old.GetOwner([Security.Principal.SecurityIdentifier]))
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($sid in @($self.Value, 'S-1-5-18', 'S-1-5-32-544')) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit', [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
  }
  $info.SetAccessControl($acl)
  $check = $info.GetAccessControl()
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($check.GetSecurityDescriptorBinaryForm(), 0)
  $tab = [string][char]9
  [Console]::Out.WriteLine('CURRENT' + $tab + $self.Value)
  [Console]::Out.WriteLine('OWNER' + $tab + $check.GetOwner([Security.Principal.SecurityIdentifier]).Value)
  [Console]::Out.WriteLine('DACL' + $tab + ($null -ne $raw.DiscretionaryAcl).ToString())
  [Console]::Out.WriteLine('PROTECTED' + $tab + $check.AreAccessRulesProtected.ToString())
  [Console]::Out.WriteLine('COUNT' + $tab + $raw.DiscretionaryAcl.Count.ToString())
  foreach ($rule in $check.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    [Console]::Out.WriteLine('RULE' + $tab + $rule.IdentityReference.Value + $tab + [string]$rule.AccessControlType + $tab + ([int]$rule.FileSystemRights).ToString() + $tab + $rule.IsInherited.ToString() + $tab + [string]$rule.InheritanceFlags + $tab + [string]$rule.PropagationFlags)
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.ToString())
  exit 1
}
`;
    const system = environment.SystemRoot || environment.WINDIR;
    const original = execFileSync(path.join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(prepareHome, 'utf16le').toString('base64'),
    ], { env: environment, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', windowsHide: true });
    fs.writeFileSync(path.join(directory, 'home-acl-original.txt'), original);
    const lines = original.trim().split(/\r?\n/).map(line => line.split('\t'));
    const fields = Object.fromEntries(lines.filter(line => line[0] !== 'RULE'));
    const rules = lines.filter(line => line[0] === 'RULE').map(line => ({ sid: line[1], type: line[2], mask: Number(line[3]), inherited: line[4] === 'True', inheritance: line[5], propagation: line[6] }));
    const trusted = new Set([fields.CURRENT, 'S-1-5-18', 'S-1-5-32-544']);
    result.homeAcl = { currentSid: fields.CURRENT, ownerSid: fields.OWNER, daclPresent: fields.DACL === 'True', protected: fields.PROTECTED === 'True', rawAceCount: Number(fields.COUNT), rules };
    if (!fields.CURRENT || !result.homeAcl.daclPresent || !result.homeAcl.protected || !trusted.has(fields.OWNER)
        || rules.length !== trusted.size || result.homeAcl.rawAceCount !== rules.length
        || new Set(rules.map(rule => rule.sid)).size !== trusted.size
        || rules.some(rule => !trusted.has(rule.sid) || rule.type !== 'Allow' || rule.mask !== 2032127
          || rule.inherited || rule.inheritance !== 'ContainerInherit, ObjectInherit' || rule.propagation !== 'None')) {
      throw new Error('Independent fake-home ACL readback failed');
    }
    for (const name of ['APPDATA', 'LOCALAPPDATA', 'TEMP', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR']) fs.mkdirSync(environment[name], { recursive: true });
    if (phase === 'pi') environment.ELECTRON_RUN_AS_NODE = '1';
    const command = plan(phase, directory);
    const shard = testShard(phase);
    if (shard) result = { ...result, shard: `${shard.index}/${shard.total}` };
    if (Array.isArray(command.files) && command.files.length === 0) {
      result = { ...result, skipped: true, reason: `WINDOWS_CHECK_TEST_FILES has no ${phase} files` };
      fs.writeFileSync(path.join(directory, 'summary.json'), JSON.stringify(result, null, 2));
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (phase === 'terminal') environment.CHECK_ELECTRON_MODE = 'window';
    result.attempts = [];
    if (command.prepare) result.prepare = await execute(command.prepare, environment, directory, 'pretest');
    result.attempts.push(await execute(command, environment, directory, phase));
    let last = result.attempts[0];
    if (phase === 'terminal') {
      const probe = path.join(directory, 'terminal-window.json');
      const first = fs.existsSync(probe) ? JSON.parse(fs.readFileSync(probe, 'utf8')) : null;
      if (last.exitCode !== 0 && (!first || ['electron-ready', 'electron-window'].includes(first.stage))) {
        environment.CHECK_ELECTRON_MODE = 'headless';
        last = await execute(command, environment, directory, 'terminal-headless');
        result.attempts.push(last);
      }
    }
    result.ok = last.exitCode === 0 && !last.timedOut && !last.error
      && (!result.prepare || (result.prepare.exitCode === 0 && !result.prepare.timedOut));
    if (phase === 'terminal') {
      const probeFile = path.join(directory, `terminal-${environment.CHECK_ELECTRON_MODE}.json`);
      result.probe = fs.existsSync(probeFile) ? JSON.parse(fs.readFileSync(probeFile, 'utf8')) : null;
      result.ok = result.ok && result.probe?.ok === true && result.probe?.ptyClosed === true;
      if (result.probe?.ptyPid && !result.probe.ptyClosed) {
        try {
          result.ptyCleanup = execFileSync(path.join(process.env.SystemRoot, 'System32/taskkill.exe'), ['/PID', String(result.probe.ptyPid), '/T', '/F'], { encoding: 'utf8', timeout: 15000 });
        } catch (error) { result.ptyCleanupError = error.message; }
      }
    }
    if (phase === 'root-tests' || phase === 'renderer-tests') {
      const events = path.join(directory, 'events.jsonl');
      result.tests = summarizeTests(fs.existsSync(events) ? fs.readFileSync(events, 'utf8') : '', command.files);
      result.ok = result.ok && result.tests.complete && result.tests.counts.failed === 0 && result.tests.counts.cancelled === 0;
    }
    if (phase === 'build') {
      result.outputs = ['desktop/renderer/dist/index.html', 'desktop/renderer/dist-mobile/index.html'].map(file => ({ file, exists: fs.existsSync(path.join(root, file)) }));
      result.ok = result.ok && result.outputs.every(file => file.exists);
    }
    if (phase === 'pi') {
      result.versionOutput = fs.readFileSync(path.join(directory, 'pi.stdout.log'), 'utf8').trim();
      const expected = require('../../desktop/node_modules/@earendil-works/pi-coding-agent/package.json').version;
      result.ok = result.ok && result.versionOutput.split(/\r?\n/).some(line => line.trim() === expected);
    }
  } catch (error) { result.error = error.stack; }
  fs.writeFileSync(path.join(directory, 'summary.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
