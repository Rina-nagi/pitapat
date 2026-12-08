const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { bash, quote, toShellPath } = require('./agent-shell');

const CIM = `$PSModuleAutoLoadingPreference='None';Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop;Import-Module CimCmdlets -ErrorAction Stop;$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$tag=[Console]::In.ReadToEnd();$rows=@(Get-CimInstance Win32_Process | Where-Object {$_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($tag)} | ForEach-Object {[pscustomobject]@{pid=[int]$_.ProcessId;ppid=[int]$_.ParentProcessId;name=$_.Name;birthTicks=$_.CreationDate.ToUniversalTime().ToFileTimeUtc().ToString()}});[Console]::Write((ConvertTo-Json -InputObject $rows -Compress))`;

class CommandProcesses {
  constructor(t) {
    this.marker = crypto.randomUUID().replaceAll('-', '');
    this.directory = fs.mkdtempSync(path.join(os.tmpdir(), `command ${this.marker} '-`));
    this.finished = false;
    t.after(() => {
      if (process.platform === 'win32' && !this.finished) {
        const rows = this.snapshot();
        const ids = new Set(rows.map(row => row.pid));
        const roots = rows.filter(row => !ids.has(row.ppid));
        if (roots.length) {
          const taskkill = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
          spawnSync(taskkill, ['/F', '/T', ...roots.flatMap(row => ['/PID', String(row.pid)])], { windowsHide: true, timeout: 10000 });
          assert.deepEqual(this.snapshot(), [], 'fixture teardown left an owned process');
        }
      }
      fs.rmSync(this.directory, { recursive: true, force: true });
    });
  }

  static async waitFor(condition, milliseconds) {
    const deadline = Date.now() + milliseconds;
    while (!condition()) {
      if (Date.now() >= deadline) throw new Error('command fixture did not reach the expected state');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return true;
  }

  program(name) {
    if (process.platform !== 'win32') return name;
    const file = path.join(this.directory, `${name}.exe`);
    if (!fs.existsSync(file)) fs.copyFileSync(path.resolve(path.dirname(bash), '../usr/bin', `${name}.exe`), file);
    return quote(toShellPath(file));
  }

  command(text) {
    if (process.platform !== 'win32') return text;
    const directory = toShellPath(path.resolve(path.dirname(bash), '../usr/bin'));
    return `export PATH=${quote(directory)}:"$PATH"; ${text}`;
  }

  static node(script, args) {
    return [toShellPath(process.execPath), '-e', script, ...args].map(quote).join(' ');
  }

  snapshot() {
    const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(CIM, 'utf16le').toString('base64')], {
      input: this.marker, encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return JSON.parse(result.stdout);
  }

  finish() {
    const rows = this.snapshot();
    assert.deepEqual(rows, [], 'the command group or a native descendant survived');
    this.finished = true;
    return rows;
  }

  count(name, group) {
    if (process.platform === 'win32') return this.snapshot().filter(row => row.name.toLowerCase() === `${name}.exe`).length;
    try {
      return execFileSync('pgrep', ['-g', String(group), '-x', name], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length;
    } catch (error) {
      if (error.status === 1) return 0;
      throw error;
    }
  }

  alive(pid) {
    if (process.platform === 'win32') return this.snapshot().some(row => row.pid === pid);
    try { process.kill(pid, 0); return true; } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  }
}

module.exports = CommandProcesses;
