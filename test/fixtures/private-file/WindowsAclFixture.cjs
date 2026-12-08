const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

class WindowsAclFixture {
  constructor() {
    this.system = process.env.SystemRoot || process.env.windir;
  }

  grantRead(file, sid) {
    const permission = fs.statSync(file).isDirectory() ? '(OI)(CI)R' : 'R';
    const result = this.icacls([file, '/grant', `*${sid}:${permission}`]);
    assert.equal(result.status, 0, result.stderr);
  }

  currentSid(file) {
    if (!this.self) this.self = this.read(file).currentSid;
    return this.self;
  }

  clearDenial(file) {
    const result = this.icacls([file, '/remove:d', `*${this.currentSid(file)}`]);
    assert.equal(result.status, 0, result.stderr);
  }

  deny(file, right) {
    const result = this.icacls([file, '/deny', `*${this.currentSid(file)}:(${right})`]);
    assert.equal(result.status, 0, result.stderr);
  }

  icacls(args) {
    const [file, ...permissions] = args;
    return childProcess.spawnSync(path.join(this.system, 'System32/icacls.exe'), [path.toNamespacedPath(path.resolve(file)), ...permissions], {
      encoding: 'utf8', timeout: 5000, windowsHide: true,
    });
  }

  protectFile(file) {
    const self = this.read(file).currentSid;
    const result = this.icacls([
      file, '/inheritance:r', '/grant:r', ...[self, 'S-1-5-18', 'S-1-5-32-544'].map(sid => `*${sid}:F`),
    ]);
    assert.equal(result.status, 0, result.stderr);
  }

  read(file) {
    const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
  $p = $env:PRIVATE_ACL_FIXTURE_PATH
  $info = if ([IO.Directory]::Exists($p)) { [IO.DirectoryInfo]::new($p) } else { [IO.FileInfo]::new($p) }
  $acl = $info.GetAccessControl()
  $tab = [string][char]9
  [Console]::Out.WriteLine($acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::All))
  [Console]::Out.WriteLine([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
  [Console]::Out.WriteLine($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value)
  [Console]::Out.WriteLine($acl.AreAccessRulesProtected.ToString())
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    [Console]::Out.WriteLine($rule.IdentityReference.Value + $tab + [string]$rule.AccessControlType + $tab + ([int]$rule.FileSystemRights).ToString() + $tab + $rule.IsInherited.ToString() + $tab + [string]$rule.InheritanceFlags + $tab + [string]$rule.PropagationFlags)
  }
} catch { [Console]::Error.WriteLine($_.Exception.ToString()); exit 1 }
`;
    const result = childProcess.spawnSync(path.join(this.system, 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
    ], { env: { ...process.env, PRIVATE_ACL_FIXTURE_PATH: path.toNamespacedPath(path.resolve(file)) }, encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    const [sddl, currentSid, ownerSid, protectedText, ...rules] = result.stdout.trim().split(/\r?\n/);
    return {
      sddl, currentSid, ownerSid, protected: protectedText === 'True',
      rules: rules.map(line => {
        const [sid, type, mask, inherited, inheritance, propagation] = line.split('\t');
        return { sid, type, mask: Number(mask), inherited: inherited === 'True', inheritance, propagation };
      }),
    };
  }
}

module.exports = WindowsAclFixture;
