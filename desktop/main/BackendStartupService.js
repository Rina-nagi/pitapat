const fs = require('node:fs');
const path = require('node:path');
const startupPaths = require('../../kit/core/startup/startupPaths');
const runCommand = require('../../kit/core/command/runCommand');

const TASK_QUERY = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop
Import-Module ScheduledTasks -ErrorAction Stop
$tasks = @(Get-ScheduledTask -TaskPath '\\')
$exists = @($tasks | Where-Object { $_.TaskName -eq $env:MOUSECREW_SVC_TASK }).Count -gt 0
@{ exists = $exists } | ConvertTo-Json -Compress`;

class BackendStartupService {
  constructor({ platform, home, env, run = runCommand }) {
    this.platform = platform;
    this.home = home;
    this.env = env;
    this.run = run;
  }

  async installed() {
    if (this.platform === 'darwin') {
      try { fs.statSync(startupPaths.macPlist(this.home)); return true; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }
    if (this.platform !== 'win32') return false;
    try { fs.statSync(startupPaths.windowsDefinition(this.home, this.env)); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    const env = { MOUSECREW_SVC_TASK: startupPaths.SCHEDULED_TASK };
    for (const key of ['SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'PATH']) {
      if (this.env[key]) env[key] = this.env[key];
    }
    const root = env.SystemRoot || env.SYSTEMROOT;
    if (!root) throw new Error('无法读取系统计划任务。');
    const executable = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = await this.run(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(TASK_QUERY, 'utf16le').toString('base64')], { timeout: 10000, env });
    const value = JSON.parse(result.stdout.trim());
    if (typeof value.exists !== 'boolean') throw new Error('无法读取系统计划任务。');
    return value.exists;
  }
}

module.exports = BackendStartupService;
