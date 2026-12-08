'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const BackendStartupService = require('../desktop/main/BackendStartupService');
const WindowsScheduledTasks = require('../src/lib/WindowsScheduledTasks');
const serviceTask = require('../src/lib/system-service-windows-task');
const startupPaths = require('../kit/core/startup/startupPaths');

// Without an explicit Import-Module, PowerShell finds a cmdlet by scanning every
// installed module; on a machine without a module analysis cache that takes
// 15-23 seconds per launch, longer than the 5 and 10 second limits on two of
// these queries.
const MODULE_OF = {
  'Get-ScheduledTask': 'ScheduledTasks',
  'Get-ScheduledTaskInfo': 'ScheduledTasks',
  'Get-CimInstance': 'CimCmdlets',
  'ConvertTo-Json': 'Microsoft.PowerShell.Utility',
  'ConvertFrom-Json': 'Microsoft.PowerShell.Utility',
  'New-Object': 'Microsoft.PowerShell.Utility',
  'Write-Output': 'Microsoft.PowerShell.Utility',
  'Select-Object': 'Microsoft.PowerShell.Utility',
  'Sort-Object': 'Microsoft.PowerShell.Utility',
  'Measure-Object': 'Microsoft.PowerShell.Utility',
};
const ALWAYS_LOADED = new Set(['Import-Module', 'Where-Object', 'ForEach-Object']);
const CMDLET = /\b[A-Z][A-Za-z]+-[A-Z][A-Za-z]+\b/g;
const NOT_FOUND = /is not recognized|CommandNotFound|无法将.+识别为/;

function decoded(args) {
  return Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
}

async function capturedScripts(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-ps-imports-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { SystemRoot: process.env.SystemRoot || 'C:\\Windows', LOCALAPPDATA: path.join(root, 'local') };
  const scripts = [];
  const record = name => async (command, args, options) => {
    scripts.push({ name, script: decoded(args), env: options.env });
    return { status: 0, stdout: '{"ok":true,"exists":false,"pid":null,"pids":[]}', stderr: '' };
  };
  const ctx = {
    home: root, env, taskName: 'mousecrew-imports-probe-absent',
    nodePath: path.join(root, 'absent-node.exe'), binPath: path.join(root, 'absent-bin.js'),
  };
  await serviceTask.describe(ctx, record('DESCRIBE_SCRIPT'));
  await serviceTask.runningBackendPid(ctx, record('FIND_SCRIPT'), path.join(root, 'absent-data'));
  await serviceTask.launcherPids(ctx, record('LAUNCHER_SCRIPT'));
  await new WindowsScheduledTasks({ run: record('STATUS_SCRIPT'), within: promise => promise, env })
    .status('\\mousecrew-imports-probe\\absent');
  const definition = startupPaths.windowsDefinition(root, env);
  fs.mkdirSync(path.dirname(definition), { recursive: true });
  fs.writeFileSync(definition, '');
  await new BackendStartupService({ platform: 'win32', home: root, env, run: record('TASK_QUERY') }).installed();
  return scripts;
}

test('every product PowerShell script imports the module of each cmdlet before it uses the cmdlet', async t => {
  const scripts = await capturedScripts(t);
  assert.deepEqual(scripts.map(entry => entry.name),
    ['DESCRIBE_SCRIPT', 'FIND_SCRIPT', 'LAUNCHER_SCRIPT', 'STATUS_SCRIPT', 'TASK_QUERY']);
  const problems = [];
  for (const { name, script } of scripts) {
    for (const match of script.matchAll(CMDLET)) {
      const cmdlet = match[0];
      if (ALWAYS_LOADED.has(cmdlet)) continue;
      const module = MODULE_OF[cmdlet];
      if (!module) { problems.push(`${name}: ${cmdlet} is not in the module table`); continue; }
      const imported = script.indexOf(`Import-Module ${module} -ErrorAction Stop`);
      if (imported < 0 || imported > match.index) problems.push(`${name}: ${cmdlet} is used before Import-Module ${module}`);
    }
  }
  assert.deepEqual([...new Set(problems)], []);
});

test('with module autoloading off, every product PowerShell script still runs and answers JSON', {
  skip: process.platform !== 'win32',
}, async t => {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  for (const { name, script, env } of await capturedScripts(t)) {
    const strict = Buffer.from(`$PSModuleAutoLoadingPreference = 'None'\n${script}`, 'utf16le').toString('base64');
    const defined = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
    const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', strict], {
      encoding: 'utf8', env: { ...process.env, ...defined }, timeout: 60_000, windowsHide: true,
    });
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    assert.equal(result.error, undefined, `${name}: ${result.error?.message}`);
    assert.doesNotMatch(output, NOT_FOUND, `${name} needs a module it does not import: ${output.slice(0, 400)}`);
    assert.equal(result.status, 0, `${name}: ${output.slice(0, 400)}`);
    assert.doesNotThrow(() => JSON.parse(result.stdout.trim()), `${name} answered ${result.stdout.slice(0, 200)}`);
  }
});
